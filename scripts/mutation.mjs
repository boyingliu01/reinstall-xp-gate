#!/usr/bin/env node
/**
 * Mutation runner: inject a known defect into production code, run the suite,
 * and require it to fail. Restores the original file afterwards, always.
 *
 * WHY THIS EXISTS
 * ---------------
 * A green suite proves the tests agree with the code, not that the tests would
 * notice if the code were wrong. The distinction is not academic here: the
 * first version of `pruneDeadRoots removes only copies identical to the
 * published package` passed whether or not the hash comparison existed, because
 * its edited copy was named something the loop never visited. 84/84 green,
 * silent data-loss bug unguarded.
 *
 * Every mutation below corresponds to a real safety property of this skill:
 * deleting the wrong directory, overwriting a user's edit, or reporting an
 * outdated tool as current. If a mutation survives, the property is untested.
 *
 * Usage:
 *   node scripts/mutation.mjs            # run all, report survivors
 *   node scripts/mutation.mjs --verbose  # show the failing test names
 *
 * Exit 1 if any mutation survives.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { parseFailCount } from './lib/testreport.mjs';
import { MUTATIONS } from './lib/mutations.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');


function runSuite() {
  // No `shell: true`: under a shell `process.execPath` is
  // "C:\Program Files\nodejs\node.exe" and the space splits the command, so
  // every mutation would report SURVIVED because the suite never ran.
  //
  // The files are enumerated here rather than passed as 'tests/*.test.mjs'.
  // Node's test runner expands a glob on Windows but NOT on Linux -- CI caught
  // this as "Could not find '.../tests/*.test.mjs'". Listing the files removes
  // the dependency on who does the expanding.
  let files = [];
  try {
    files = fs.readdirSync(path.join(root, 'tests'))
      .filter((f) => f.endsWith('.test.mjs'))
      .map((f) => path.join('tests', f));
  } catch (error) {
    // Zero test files would make every mutation "survive" or "die" for reasons
    // unrelated to the code, so this is reported as a runner problem.
    return { failed: -1, out: `cannot read tests/: ${error.message}`, status: null };
  }
  let r;
  try {
    r = spawnSync(process.execPath, ['--test', ...files], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    return { failed: -1, out: `cannot run the suite: ${error.message}`, status: null };
  }
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  // -1 signals "could not read a count" (see lib/testreport.mjs). Treating that
  // as 0 would report a crashed runner as a surviving mutation; treating it as
  // >0 would report every mutation as killed. Neither is true, so the caller
  // records a distinct ERROR outcome.
  return { failed: parseFailCount(out), out, status: r.status };
}

/**
 * A mutation left in place by an INTERRUPTED run poisons everything after it.
 *
 * MEASURED 2026-12-10: a run interrupted part-way left
 * `backups.mjs::pruneBackups` holding the injected `stampedNames(root).slice(keep)`
 * -- a real defect that deletes every agent's backups instead of the oldest per
 * agent. It sat in the working tree looking like ordinary work, and the next
 * commit would have carried it. The `finally` below restores a file when the
 * LOOP throws; nothing restores it when the PROCESS is killed.
 *
 * So the run now records what it is about to change and restores it on the way
 * out, including on SIGINT/SIGTERM, and it refuses to start if a previous
 * interrupted run left a marker behind.
 */
const STATE_DIR = path.join(root, '.mutation-state');
const STATE_FILE = path.join(STATE_DIR, 'in-progress.json');

function restoreFromState() {
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return false;
  }
  let restored = 0;
  for (const [file, contents] of Object.entries(state.files || {})) {
    try {
      fs.writeFileSync(path.join(root, file), contents, 'utf8');
      restored += 1;
    } catch {
      // Report below; a failed restore is exactly what the guard is for.
    }
  }
  fs.rmSync(STATE_FILE, { force: true });
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
  console.log(`mutation: restored ${restored} file(s) from an interrupted run`);
  return true;
}

/** Record the original text of a file before it is mutated. */
function noteOriginal(file, contents) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  let state = { files: {} };
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    // No state yet: start one.
  }
  state.files[file] = contents;
  fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8');
}

function clearOriginal(file) {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    delete state.files[file];
    if (Object.keys(state.files).length === 0) fs.rmSync(STATE_DIR, { recursive: true, force: true });
    else fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8');
  } catch {
    // Nothing recorded is the desired end state.
  }
}

// A previous run that died here left mutated sources behind: put them back
// before doing anything else, so this run starts from the user's code.
restoreFromState();

// Ctrl-C is the way this actually happens; restore before exiting.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    restoreFromState();
    process.exit(130);
  });
}

const results = [];

for (const m of MUTATIONS) {
  const abs = path.join(root, m.file);
  const original = fs.readFileSync(abs, 'utf8');

  if (!original.includes(m.from)) {
    results.push({ ...m, outcome: 'SKIPPED', detail: 'anchor not found -- mutation is stale' });
    continue;
  }

  try {
    noteOriginal(m.file, original);
    fs.writeFileSync(abs, original.replace(m.from, m.to), 'utf8');
    const { failed, out, status } = runSuite();
    if (failed < 0) {
      // The suite could not even report a count: the runner is broken, not the
      // mutation. Reporting SURVIVED here would send the next person hunting
      // for a missing test instead of a broken invocation.
      results.push({ ...m, outcome: 'ERROR', detail: `no test count in output (exit ${status})` });
      continue;
    }
    const killed = failed > 0;
    const names = killed && verbose
      ? [...out.matchAll(/^\u2716 (.+?) \(\d/gm)].map((x) => x[1]).slice(0, 3)
      : [];
    results.push({ ...m, outcome: killed ? 'KILLED' : 'SURVIVED', failed, names });
  } finally {
    // Unconditional: a surviving mutation left in place would poison every
    // later run and any commit made in between.
    fs.writeFileSync(abs, original, 'utf8');
    clearOriginal(m.file);
  }
}

const killed = results.filter((r) => r.outcome === 'KILLED').length;
const survived = results.filter((r) => r.outcome === 'SURVIVED');
const skipped = results.filter((r) => r.outcome === 'SKIPPED');
const errored = results.filter((r) => r.outcome === 'ERROR');

console.log('\nMutation report\n');
for (const r of results) {
  const mark = { KILLED: 'kill', SURVIVED: 'MISS', SKIPPED: 'skip', ERROR: 'ERR ' }[r.outcome];
  console.log(`  [${mark}] ${r.name}`);
  if (r.outcome === 'SURVIVED') console.log(`         breaks: ${r.breaks}`);
  if (r.outcome === 'SKIPPED') console.log(`         ${r.detail}: ${r.file}`);
  if (r.outcome === 'ERROR') console.log(`         runner problem, not a test gap: ${r.detail}`);
  if (verbose && r.names && r.names.length) console.log(`         caught by: ${r.names.join('; ')}`);
}

console.log(`\n  ${killed}/${MUTATIONS.length} mutations killed`);
if (skipped.length) console.log(`  ${skipped.length} skipped (stale anchor -- update the mutation)`);
if (errored.length) {
  console.log(`\n  ${errored.length} mutation(s) could not be evaluated: the runner failed, not the tests.`);
  process.exit(1);
}
if (survived.length) {
  console.log(`\n  ${survived.length} mutation(s) SURVIVED: the suite does not cover these properties.`);
  process.exit(1);
}
if (skipped.length) {
  // A stale anchor is not a pass. MEASURED: a refactor that moved eight
  // mutations left them all "[skip] anchor not found", and this script printed
  // "every mutated defect was caught" and exited 0 -- eight of nineteen checks
  // silently gone while the gate looked healthier than before. Exiting 0 here
  // would let the next refactor do the same thing.
  console.log(`\n  ${skipped.length} mutation(s) could not run: their anchor is gone.`);
  console.log('  Update the anchor in scripts/lib/mutations.mjs; a skipped property is unverified, not caught.');
  process.exit(1);
}
console.log(`  every one of the ${MUTATIONS.length} mutated defects was caught\n`);
process.exit(0);
