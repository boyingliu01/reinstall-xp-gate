#!/usr/bin/env node
/**
 * Standalone gate audit: answer "are the gates still effective right now"
 * without reinstalling anything.
 *
 * `reinstall.mjs` was previously the only entry point, which meant the only way
 * to ask whether the gates still block was to tear down and rebuild the
 * installation. Those are different questions and should not share a command.
 *
 * Three layers, reported separately:
 *   1. Static parity -- are the skills/plugins/hooks on disk the right ones
 *      (delegated to verify.mjs, unchanged)
 *   2. Gray box -- do the gates actually reject a planted defect
 *      (lib/gatecheck.mjs; this is the part verify.mjs never had)
 *   3. Whole tree -- does xp-gate's own complexity gate measure this repository
 *      and find nothing over threshold (lib/gate3-full-tree.mjs; `check --all`)
 *
 * Exit 1 if any layer fails, so it is usable as CI.
 *
 * Usage:
 *   node scripts/audit.mjs             # all three layers
 *   node scripts/audit.mjs --static    # parity only, no gate execution
 *   node scripts/audit.mjs --gates     # gray box + whole-tree complexity
 *   node scripts/audit.mjs --json
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { auditGates } from './lib/gatecheck.mjs';
import { wholeTreeReport } from './lib/gate3-full-tree.mjs';
import { item, section, table, MARK } from './lib/report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);

if (has('--help') || has('-h')) {
  console.log(`Usage: node scripts/audit.mjs [--static] [--gates] [--json]

  --static   Only check on-disk parity (skills, plugins, hooks)
  --gates    Only check that gates block planted defects, and that xp-gate's
             own complexity gate really measures this whole repository
  --json     Machine-readable output

Exit code 1 if any check fails.`);
  process.exitCode = 0;
}

const wantStatic = !has('--gates');
const wantGates = !has('--static');

/** One script run, JSON out. Used by the parity layer. */
function runScriptJson(script, args) {
  const r = spawnSync(process.execPath, [path.join(here, script), ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const raw = String(r.stdout || '');
  const start = raw.indexOf('{');
  if (start < 0) return { error: (r.stderr || raw).slice(0, 300) };
  try {
    return JSON.parse(raw.slice(start));
  } catch (error) {
    return { error: `${script} output not parseable: ${error.message}` };
  }
}

function runStatic() {
  // verify.mjs already knows how to compare the installed tree; reuse it via
  // its --json mode rather than duplicating the parity logic here.
  const out = runScriptJson('verify.mjs', ['--quick', '--json']);
  if (out.error) return { ok: false, checks: [], error: out.error };
  return out;
}

function printStatic(staticResult) {
  section('Layer 1 — on-disk parity');
  if (staticResult.error) {
    item(MARK.FAIL, `verify.mjs did not produce results: ${staticResult.error}`);
    return;
  }
  const markFor = { FAIL: MARK.FAIL, WARN: MARK.WARN, SKIP: MARK.SKIP };
  for (const c of staticResult.checks) {
    item(markFor[c.status] || MARK.PASS, `${c.name}: ${c.detail}`);
  }
}

function printGates(gates) {
  section('Layer 2 — do the gates actually block');
  console.log('  Each case runs twice: a clean tree (control) and the same tree with');
  console.log('  a defect planted. A gate is trustworthy only if it separates them.\n');
  table(
    ['Gate', 'Clean', 'Planted', 'Verdict'],
    gates.cases.map((c) => [String(c.id), c.cleanVerdict, c.dirtyVerdict, verdictLabel(c)]),
  );
  const s = gates.summary;
  console.log('');
  if (s.invalid) {
    item(MARK.WARN, `${s.invalid} case(s) unmeasurable: the control tree itself was blocked, so nothing can be concluded about the planted defect`);
  }
  if (s.failed) item(MARK.FAIL, `${s.failed}/${s.total} gate case(s) did not block a planted defect`);
  else if (s.ok) item(MARK.PASS, `${s.ok}/${s.total} gate case(s) blocked the planted defect and passed the control`);
  if (s.knownGaps) item(MARK.WARN, `${s.knownGaps} case(s) are known upstream gaps, reported but not counted`);
}

function verdictLabel(c) {
  if (c.knownGap) return 'KNOWN GAP';
  if (c.measurementValid === false) return 'UNMEASURABLE';
  return c.ok ? 'ok' : 'FAILED';
}

/**
 * Layer 3: xp-gate's own complexity gate, run over the whole tree.
 *
 * The section is printed with the verdict because this layer answers a question
 * about a subprocess three steps removed -- "did the gate really look at this
 * repository?" -- and a reader who only sees "PASS" has to take that on trust.
 *
 * `measured` is kept separate from `ok` in the report: a Gate 3 that printed
 * `SKIPPED` is neither a pass nor a violation, and folding it into either is how
 * a tree nobody scanned gets certified.
 */
function printComplexity(complexity) {
  section('Layer 3 — whole-tree complexity (xp-gate Gate 3, GATE_SCOPE=all)');
  console.log(complexity.section ? indent(complexity.section) : '  （xp-gate 的报告里没有 Gate 3 的输出）');
  console.log('');
  item(complexity.ok ? MARK.PASS : MARK.FAIL, complexity.detail);
}

/** Two spaces per line, so the gate's own output sits under the layer heading. */
function indent(text) {
  return String(text).split('\n').map((line) => `  ${line}`).join('\n');
}

const result = { ok: true, static: null, gates: null, complexity: null };

if (wantStatic) {
  result.static = runStatic();
  if (!result.static.ok) result.ok = false;
}

if (wantGates) {
  result.gates = await auditGates();
  if (!result.gates.summary.pass) result.ok = false;

  result.complexity = wholeTreeReport();
  if (!result.complexity.ok) result.ok = false;
}

// `process.exit()` does not wait for a pipe to drain. MEASURED 2026-12-10:
// the `--json` document was large enough that a reader used to receive it cut
// mid-key, and `audit` then reported its own layer as unparseable.
if (has('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  if (result.static) printStatic(result.static);
  if (result.gates) printGates(result.gates);
  if (result.complexity) printComplexity(result.complexity);

  console.log('');
  item(result.ok ? MARK.PASS : MARK.FAIL, result.ok ? 'audit passed' : 'audit FAILED');
}
process.exitCode = result.ok ? 0 : 1;
