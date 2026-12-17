#!/usr/bin/env node
/**
 * Pick the checks a change actually needs, from the files it touches (issue #16).
 *
 * WHY THIS EXISTS, MEASURED
 * -------------------------
 * A round that changed two small things ran the full suite FOUR times (394 s),
 * two of them on a tree where nothing had changed, plus mutation 4x, audit 5x
 * and hp-gate 6x. Verification cost was independent of change size, which
 * systematically teaches everyone to verify less -- in the one tool whose whole
 * point is that verification is not optional.
 *
 * The measurements behind the tiers (2026-12-09, this repository):
 *
 *   full suite (`node --test`)      6-7 s   (once measured 190 s in a loaded run)
 *   one test file                     0.16 s
 *   hp-gate                         4.5 s
 *   audit --gates (gray box)        ~5 s
 *   mutation                        145 s
 *
 * Re-measured 2026-12-17, after `hp-gate.mjs` was deleted and its job moved to
 * xp-gate's own Gate 3 (`scripts/full-tree.mjs`), load 0.7-1.2, three samples:
 *
 *   full suite (`node --test`)     14-22 s
 *   full-tree                      16-26 s
 *   audit --gates (gray box + layer 3)  25-28 s
 *
 * The scan got slower because it now runs the real gate -- and therefore its
 * whole report -- instead of a second lizard runner over one extension list.
 * That is the trade this repository accepted when it removed the duplicate.
 *
 * The expensive parts are `mutation` (does the suite catch an injected defect),
 * `audit --gates` and `full-tree`; a full unit-test run is NOT the expensive
 * part. So the tiers are cut where the cost actually jumps.
 *
 * WHAT IT IS NOT
 * --------------
 * This does not skip verification: it is the same "no skipping" rule with the
 * cost matched to the change. `--full` runs everything, and a change to a
 * production module always gets the full suite -- only documentation changes
 * are allowed to run nothing.
 *
 * Usage:
 *   node scripts/check.mjs                 # pick the tier from `git status`
 *   node scripts/check.mjs --full          # everything, including mutation
 *   node scripts/check.mjs --dry-run       # print the plan, run nothing
 *   node scripts/check.mjs --base origin/main   # diff against a ref instead
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tryReaddir } from './lib/safe-io.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] || '' : '';
};

/**
 * The tiers, cheapest first.
 *
 * A file is assigned the tier of the LAST row that matches, so the list reads
 * from "least scrutiny" to "most", and a path that matches several rows gets
 * the strictest one. Order is therefore part of the meaning.
 */
const TIERS = [
  {
    id: 'none',
    why: '只改文档：没有可执行的检查',
    match: (files) => files.every((f) => /\.(md|txt)$/i.test(f)),
  },
  {
    id: 'tests',
    why: '只改测试：只跑改动的测试文件',
    match: (files) => files.every((f) => f.startsWith('tests/')),
  },
  {
    id: 'lib',
    why: '改脚本库：全量测试 + 全树复杂度（xp-gate Gate 3）',
    match: (files) => files.some((f) => f.startsWith('scripts/lib/')) && !files.some(isEntryScript),
  },
  {
    id: 'entry',
    why: '改入口脚本：全量测试 + 灰盒 audit（其第 3 层就是全树复杂度）',
    match: (files) => files.some(isEntryScript),
  },
  {
    id: 'full',
    why: '发版级：全部 + mutation',
    match: () => has('--full'),
  },
];

/** Entry points: they shell out and mutate the machine, so the gray box runs. */
function isEntryScript(file) {
  return /^scripts\/[^/]+\.mjs$/.test(file) && !file.startsWith('scripts/lib/');
}

/** `git` with its failure modes folded into one string, or `{ stdout }`. */
function runGit(args) {
  const label = `git ${args.join(' ')}`;
  try {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    return failureOf(r) || { stdout: String(r.stdout || '') };
  } catch (error) {
    return { error: `${label}: ${error.message}` };
  }
}

/** The failure a spawnSync result represents, or null when it succeeded. */
function failureOf(r) {
  if (r.error) return { error: r.error.message };
  if (r.status !== 0) return { error: String(r.stderr || '').trim() || `exit ${r.status}` };
  return null;
}

/**
 * Paths out of `git status --porcelain` or `git diff --name-only`.
 *
 * The two formats need different offsets, and getting one of them wrong selects
 * the wrong tier -- or, as here, crashes the selector outright.
 */
export function parseStatus(stdout, isDiff) {
  return statusLines(stdout).map((line) => (isDiff ? line : porcelainPath(line)).trim()).filter(Boolean);
}

/** `git status --porcelain` prefixes two status columns and a space. */
const STATUS_PREFIX_LENGTH = 3;

function statusLines(stdout) {
  return String(stdout || '').split('\n').filter(Boolean);
}

/**
 * The path on a porcelain line, which is a rename when it contains ` -> `.
 *
 * A renamed file reaches the tier decision as its DESTINATION: that is the file
 * that now exists and whose content a check would run against. Slicing a rename
 * line at column 3 yields `old -> new`, which matches no rule and silently falls
 * into the "unclassifiable" tier -- the silent pass this selector exists to stop.
 */
function porcelainPath(line) {
  const cut = line.slice(STATUS_PREFIX_LENGTH);
  return cut.includes(' -> ') ? cut.split(' -> ').pop() : cut;
}

/** Files this change touches: working tree + staged, or a ref diff. */
function changedFiles() {
  const base = valueOf('--base');
  const args = base ? ['diff', '--name-only', base] : ['status', '--porcelain', '--untracked-files=all'];
  // `spawnSync` reports failure in its result rather than throwing; the wrong
  // status is turned into an error here because acting on an empty file list
  // would mean "nothing to check", which is the silent pass this file exists
  // to prevent.
  const r = runGit(args);
  if (r.error) return { files: [], error: r.error };
  return { files: parseStatus(r.stdout, Boolean(base)), error: '' };
}

/**
 * What each tier adds on top of "a test run".
 *
 * As a table because the same thing spelled as a chain of conditions measured
 * CCN 10 against this project's ceiling of 5, and because "which tier runs what"
 * is precisely the decision this file exists to make legible.
 */
const TIER_CHECKS = {
  none: { tests: false, extra: [] },
  tests: { tests: true, extra: [] },
  lib: { tests: true, extra: [['script', 'scripts/full-tree.mjs']] },
  // `audit --gates` runs the gray box AND layer 3, which is the whole-tree
  // complexity scan -- so `entry`/`full` get it from there rather than running
  // `full-tree.mjs` a second time for the same answer.
  entry: { tests: true, extra: [['script', 'scripts/audit.mjs', '--gates']] },
  full: {
    tests: true,
    extra: [['script', 'scripts/audit.mjs', '--gates'], ['script', 'scripts/mutation.mjs']],
  },
};

/** The commands a tier runs, in order. */
export function planFor(tier, files) {
  const spec = TIER_CHECKS[tier] || TIER_CHECKS.entry;
  const testFiles = files.filter((f) => /^tests\/.*\.test\.mjs$/.test(f));
  const onlyTests = tier === 'tests' && testFiles.length > 0;
  return { commands: [...(spec.tests ? [testCommand(onlyTests, testFiles)] : []), ...spec.extra], onlyTests };
}

/** The test-run command: a single file when that is all that changed. */
function testCommand(onlyTests, testFiles) {
  return onlyTests ? ['--test', ...testFiles] : ['--test', 'all'];
}

/** Choose the strictest tier whose condition holds. */
export function chooseTier(files) {
  if (!files.length) return { id: 'none', why: '没有改动：无需检查' };
  return [...TIERS].reverse().find((t) => t.match(files)) || { id: 'entry', why: '无法归类，按入口脚本处理' };
}

/** Run one planned command; returns true on success. */
function runOne(command) {
  const [kind, ...rest] = command;
  if (kind !== '--test') return run(`node ${rest.join(' ')}`, process.execPath, rest);
  if (rest[0] !== 'all') return run(`node --test ${rest.join(' ')}`, process.execPath, ['--test', ...rest]);
  // An unreadable tests directory would otherwise run zero files and report
  // success, so it is reported instead.
  const all = tryReaddir(path.join(root, 'tests'));
  if (!all.ok) {
    console.error(`check: 无法读取 tests/（${all.error}）`);
    return false;
  }
  const files = all.entries.filter((f) => f.endsWith('.test.mjs')).map((f) => path.join('tests', f));
  return run(`node --test ${files.length} file(s)`, process.execPath, ['--test', ...files]);
}

/** The plan, in the one place that decides what a reader sees. */
function printPlan(tier, files, plan) {
  console.log(`\n=== check：改动 ${files.length} 个文件 → 档位 ${tier.id} ===`);
  console.log(`  ${tier.why}`);
  for (const f of files.slice(0, 20)) console.log(`    ${f}`);
  if (files.length > 20) console.log(`    … 另有 ${files.length - 20} 个`);
  console.log(`  计划 ${plan.commands.length} 项检查`);
  for (const c of plan.commands) console.log(`    ${c.join(' ')}`);
}

function run(label, cmd, args) {
  console.log(`\n▶ ${label}`);
  try {
    const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
    if (r.error) {
      console.log(`✗ ${label} 无法启动：${r.error.message}`);
      return false;
    }
    if (r.status !== 0) console.log(`✗ ${label} 失败（退出码 ${r.status}）`);
    return r.status === 0;
  } catch (error) {
    console.log(`✗ ${label} 抛出：${error.message}`);
    return false;
  }
}

function main() {
  const { files, error } = changedFiles();
  if (error) {
    console.error(`check: 无法读取改动文件：${error}`);
    process.exit(1);
  }
  const tier = chooseTier(files);
  const plan = planFor(tier.id, files);
  printPlan(tier, files, plan);
  if (has('--dry-run')) return 0;
  for (const command of plan.commands) {
    if (!runOne(command)) return 1;
  }
  console.log(`\n✓ check 通过（档位 ${tier.id}）`);
  return 0;
}

// Importing this module must be side-effect free: `tests/check.test.mjs` needs
// `chooseTier`/`planFor`, and a bare import used to run the whole plan (the
// same trap `coverage.mjs` documents for its own parsers).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
