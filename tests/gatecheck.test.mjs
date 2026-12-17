import test from 'node:test';
import assert from 'node:assert/strict';

import { verdictOf } from '../scripts/lib/verdict.mjs';

// verdictOf is the only thing standing between a gate's output and the audit's
// verdict. Two failure modes matter:
//   - reading a clean run as broken  -> the audit cries wolf and gets ignored
//   - reading a broken run as clean  -> the audit certifies a dead gate
// Every case below pins one of those.

test('verdictOf reads the explicit block marker', () => {
  assert.equal(verdictOf('❌ BLOCKED - Secrets detected in staged files.'), 'blocked');
  assert.equal(verdictOf('Gate 8 FAILED: command failed'), 'blocked');
});

test('verdictOf reads the explicit pass marker', () => {
  assert.equal(verdictOf('     ✅ PASSED - No secrets detected.'), 'passed');
});

test('verdictOf reads a skip, including the emoji xp-gate actually prints', () => {
  assert.equal(verdictOf('⏭️  SKIPPED - Complexity (no source files to check).'), 'skipped');
  assert.equal(verdictOf('SKIPPED - no supported language files changed'), 'skipped');
});

test('verdictOf treats "Found 0 clones" as passed, not unknown', () => {
  // Gate 2 prints no ✅ marker at all. Without this branch a clean Gate 2 run
  // reads as 'unknown', which is indistinguishable from a broken parser -- the
  // audit would then be unable to tell "gate is fine" from "gate is unreadable".
  assert.equal(verdictOf('Found 0 clones.\ntime: 14.541ms'), 'passed');
});

test('verdictOf reports duplication as detected, not blocked', () => {
  // Measured: `xp-gate check 2` exits 0 with and without clones. Calling this
  // 'blocked' would be a lie about the gate's severity policy.
  assert.equal(verdictOf('Clone found (javascript)\nFound 1 clones.'), 'detected');
  assert.equal(verdictOf('Found 3 clones.'), 'detected');
});

test('verdictOf prefers blocked over detected when both appear', () => {
  // A gate that reports clones AND fails must be read as a failure; the
  // ordering of the regex checks is what guarantees that.
  assert.equal(verdictOf('Found 3 clones.\n❌ BLOCKED'), 'blocked');
});

test('verdictOf returns unknown for output it does not recognise', () => {
  // Silence must never be mistaken for success.
  assert.equal(verdictOf(''), 'unknown');
  assert.equal(verdictOf('npm warn something unrelated'), 'unknown');
});

test('verdictOf does not treat the word FAILED in a path as a failure', () => {
  // A conservative check: "FAILED" appearing as part of a filename is a real
  // possibility in test fixtures, and a false 'blocked' is the safer error, but
  // documenting the current behaviour stops someone "fixing" it blind.
  assert.equal(verdictOf('PASSED - scanned ./failed-tests.js'), 'passed');
});

// MEASURED 2026-12-17: Gate 3 embeds its whole lizard CSV in the messages when
// it blocks (gate-3.ts puts `rawOutput` into the verdict), and a CSV row for
// this repository's own `reinstall.mjs` carries the identifier `skippedLine`.
// The unbounded `/SKIPPED/i` matched inside it, so a run that BLOCKED on a
// CCN-20 function came back as `skipped` -- "nothing was measured" -- hiding a
// real finding behind a claim that nobody looked. `FAILED` already had word
// boundaries; the other three did not, and `PASSED` was the fail-open one.
const CSV_ROW_WITH_A_VERDICT_WORD = '3,1,19,1,3,"skippedLine@374-376@scripts/reinstall.mjs",'
  + '"scripts/reinstall.mjs","skippedLine","skippedLine ( r )",374,376';

test('verdictOf does not read an identifier containing a verdict word as a verdict', () => {
  assert.equal(verdictOf(CSV_ROW_WITH_A_VERDICT_WORD), 'unknown');
  assert.equal(verdictOf('const hasPassed = true;'), 'unknown');
  assert.equal(verdictOf('isBlocked: false'), 'unknown');
});

test('verdictOf still reads the real skip, pass and block tokens', () => {
  assert.equal(verdictOf('⏭️  SKIPPED - Complexity (no source files to check).'), 'skipped');
  assert.equal(verdictOf('✅ PASSED - All functions within complexity threshold (5).'), 'passed');
  assert.equal(verdictOf('❌ BLOCKED - 1 functions with CCN > 5 found.'), 'blocked');
});

test('verdictOf reads a blocked Gate 3 that carries its lizard CSV as blocked', () => {
  const block = [
    'Checking complexity for source files...',
    CSV_ROW_WITH_A_VERDICT_WORD,
    '❌ BLOCKED - 1 functions with CCN > 5 found.',
    'Refactor high-complexity functions to keep below 5 complexity.',
  ].join('\n');
  assert.equal(verdictOf(block), 'blocked');
});
