import test from 'node:test';
import assert from 'node:assert/strict';

import {
  gate3Section,
  gate3Verdict,
  printableSection,
  stripAnsi,
  wholeTreeReport,
} from '../scripts/lib/gate3-full-tree.mjs';

/**
 * The judgement that replaced `hp-gate.mjs`.
 *
 * The deleted script ran lizard itself; this one reads xp-gate's own Gate 3 out
 * of a `check --all` transcript. Everything below pins the part that is easy to
 * get wrong and impossible to notice: a gate that measured NOTHING must not be
 * reported as a gate that measured everything and found nothing.
 *
 * Fixtures are the shapes xp-gate actually prints (captured on this machine,
 * 2026-12-17), not invented ones -- a fixture that never occurs teaches nothing
 * and pins the wrong string.
 */

const PASSING = [
  '━━━ Gate 2: Duplicate Code ━━━',
  '',
  'Found 0 clones.',
  '━━━ Gate 3: Cyclomatic Complexity ━━━',
  '',
  '→ Gate 3: Cyclomatic complexity...',
  'Checking complexity for source files...',
  '✅ PASSED - All functions within complexity threshold (5).',
  '━━━ Gate 4: Clean Code + SOLID Principles ━━━',
  '',
  '📁 scripts/audit.mjs',
].join('\n');

/** What Gate 3 prints when the population is empty -- the trap this file exists for. */
const SKIPPED = [
  '━━━ Gate 3: Cyclomatic Complexity ━━━',
  '',
  '→ Gate 3: Cyclomatic complexity...',
  '⏭️  SKIPPED - Complexity (no changed files in this run (0 staged, 0 vs HEAD)'
  + ' — run with `--all` to scan the whole tree).',
  '',
  '[xp-gate check] 1 passed / 1 total',
].join('\n');

const BLOCKED = [
  '━━━ Gate 3: Cyclomatic Complexity ━━━',
  '',
  '→ Gate 3: Cyclomatic complexity...',
  'Checking complexity for source files...',
  '❌ BLOCKED - at least 1 functions with CCN > 5 found.',
  '━━━ Gate 4: Clean Code + SOLID Principles ━━━',
].join('\n');

test('a clean full-tree scan is measured and ok', () => {
  const v = gate3Verdict(PASSING);
  assert.equal(v.status, 'passed');
  assert.equal(v.measured, true);
  assert.equal(wholeTreeReport(runner(PASSING)).ok, true);
});

test('a violation blocks, and is still a measurement', () => {
  const v = gate3Verdict(BLOCKED);
  assert.equal(v.status, 'blocked');
  assert.equal(v.measured, true, 'a gate that found a violation did measure');
  assert.equal(wholeTreeReport(runner(BLOCKED)).ok, false);
});

test('a blocked Gate 3 that carries its lizard CSV is still read as blocked', () => {
  // MEASURED 2026-12-17, on this repository: Gate 3 puts the raw CSV into its
  // messages when it blocks, so the section contains our own identifiers -- and
  // `reinstall.mjs` defines `skippedLine`, which the unbounded /SKIPPED/i
  // matched. A run that found a CCN-20 function was therefore reported as
  // "Gate 3 报 SKIPPED —— 它一个可量的源文件都没找到": a real violation hidden
  // behind a claim that nobody looked. Both fail closed; only one is true.
  const blockedWithCsv = [
    '━━━ Gate 3: Cyclomatic Complexity ━━━',
    '',
    '→ Gate 3: Cyclomatic complexity...',
    'Checking complexity for source files...',
    '3,1,19,1,3,"skippedLine@374-376@scripts/reinstall.mjs","scripts/reinstall.mjs",'
      + '"skippedLine","skippedLine ( r )",374,376',
    '❌ BLOCKED - 1 functions with CCN > 5 found.',
    'Refactor high-complexity functions to keep below 5 complexity.',
    '━━━ Gate 4: Clean Code + SOLID Principles ━━━',
  ].join('\n');
  const v = gate3Verdict(blockedWithCsv);
  assert.equal(v.status, 'blocked');
  assert.equal(v.measured, true, 'a gate that found a violation did measure');
  assert.equal(wholeTreeReport(runner(blockedWithCsv)).ok, false);
  assert.match(v.detail, /CCN/);
});

test('SKIPPED is not a measurement, and never reads as ok', () => {
  // The silent pass this module exists to prevent: Gate 3 found no gradable
  // file, which says nothing about the code. `measured` is the fact that has to
  // survive, because `ok` is built from it.
  const v = gate3Verdict(SKIPPED);
  assert.equal(v.status, 'skipped');
  assert.equal(v.measured, false);
  assert.equal(wholeTreeReport(runner(SKIPPED)).ok, false);
  assert.match(v.detail, /SKIPPED/);
});

test('a transcript with no Gate 3 section at all is unknown, not clean', () => {
  const v = gate3Verdict('━━━ Gate 4: Clean Code + SOLID Principles ━━━\n✅ PASSED - whatever');
  assert.equal(v.status, 'unknown');
  assert.equal(v.measured, false);
  assert.equal(wholeTreeReport(runner('')).ok, false);
});

test("the run's own tally never answers for Gate 3", () => {
  // `[xp-gate check --all] 10 passed` is the only text after the last gate, and
  // it contains the word "passed". If it leaked into the section, a Gate 3 that
  // printed no verdict at all would be read as a pass.
  const noVerdict = [
    '━━━ Gate 3: Cyclomatic Complexity ━━━',
    '',
    '→ Gate 3: Cyclomatic complexity...',
    '[xp-gate check --all] 1 passed / 1 total',
  ].join('\n');
  const section = gate3Section(noVerdict);
  assert.doesNotMatch(section, /\[xp-gate check/, 'the tally must not be part of the section');
  assert.equal(gate3Verdict(noVerdict).status, 'unknown');
  assert.equal(wholeTreeReport(runner(noVerdict)).ok, false);
});

test('the section ends at the next gate, not at the end of the report', () => {
  const section = gate3Section(PASSING);
  assert.match(section, /Gate 3: Cyclomatic Complexity/);
  assert.doesNotMatch(section, /Gate 4/);
  assert.doesNotMatch(section, /scripts\/audit\.mjs/, "another gate's body must not be judged as Gate 3's");
});

test('colour codes do not hide the end of the section', () => {
  // A painted `━━━ Gate 4 ━━━` starts with ESC, so `^\s*━+` would not match it
  // and the next gate's SKIPPED would be read as Gate 3's verdict.
  const painted = [
    '━━━ Gate 3: Cyclomatic Complexity ━━━',
    '',
    '✅ PASSED - All functions within complexity threshold (5).',
    '\u001b[90m━━━ Gate 4: Clean Code + SOLID Principles ━━━\u001b[0m',
    '',
    '\u001b[33m⏭️  SKIPPED - something else\u001b[0m',
    '[xp-gate check --all] 10 passed / 10 total',
  ].join('\n');
  assert.equal(stripAnsi(painted).includes('\u001b'), false);
  assert.equal(gate3Verdict(painted).status, 'passed');
  assert.equal(wholeTreeReport(runner(painted)).ok, true);
});

test('a spawn failure is reported as no verdict, not as a clean tree', () => {
  const report = wholeTreeReport({ xp: () => ({ status: null, error: new Error('ENOENT'), stdout: '', stderr: '' }) });
  assert.equal(report.ok, false);
  assert.equal(report.measured, false);
  assert.equal(report.status, 'unknown');
  assert.match(report.detail, /ENOENT/);
});

test('a timeout is reported as no verdict either', () => {
  const report = wholeTreeReport({ xp: () => ({ status: null, error: null, stdout: '', stderr: '' }) });
  assert.equal(report.ok, false);
  assert.match(report.detail, /没有完成/);
});

test('a blocking section is bounded for printing, and the gap is stated', () => {
  // MEASURED 2026-12-17: a BLOCK carries Gate 3's whole lizard CSV -- 313 KB
  // here, against 19 KB when it passes. Both ends are kept because the verdict
  // lives at the END: cutting only the tail would drop `❌ BLOCKED`, which is
  // the one line a reader needs. The gap names the dropped length, because an
  // unlabelled truncation is the "too low but looks exact" shape.
  const head = '━━━ Gate 3: Cyclomatic Complexity ━━━\nChecking complexity for source files...\n';
  const tail = '❌ BLOCKED - 1 functions with CCN > 5 found.\n';
  const row = '1,1,11,1,1,"x@1-1@scripts/a.mjs","scripts/a.mjs","x","x ( )",1,1\n';
  const long = head + row.repeat(400) + tail;

  const out = printableSection(long);
  assert.ok(out.length < long.length, 'the section must be bounded');
  assert.ok(out.includes('❌ BLOCKED'), 'the verdict line must survive the bound');
  assert.match(out, /中间省略 \d+ 字符/, 'the gap must say how much was dropped');
});

test('a section that already fits is returned whole', () => {
  assert.equal(printableSection('small'), 'small');
  assert.equal(printableSection(''), '');
  assert.equal(printableSection(undefined), '');
});

/** A stub `xp()` that answers with one captured transcript. */
function runner(transcript) {
  return { xp: () => ({ status: 0, stdout: transcript, stderr: '' }) };
}
