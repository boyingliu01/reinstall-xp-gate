import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MJS_EXTS,
  REGRESSIONS,
  gatePatternOf,
  gateSourcePath,
  readGatePattern,
  stillBroken,
} from '../scripts/lib/regressions.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A compensation that outlives its defect is worse than no compensation: it
 * reads as coverage, so nobody looks again. MEASURED on 2026-12-09 -- SKILL.md
 * still said Gates 3/4/9/10 cannot see .mjs while the installed 0.41.108 listed
 * them first in LIZARD_EXTENSIONS. This test reads the live install instead of
 * the prose, so the next reinstall fails here rather than staying wrong.
 */


test('the compensation table is non-empty, or this test proves nothing', () => {
  assert.ok(REGRESSIONS.length >= 1, 'table is empty');
});

test('gatePatternOf extracts the extension list from the constant it names', () => {
  const src = "const LIZARD_EXTENSIONS = /\\.(mjs|ts|js)$/;\n";
  assert.equal(gatePatternOf(src)?.source, '\\.(mjs|ts|js)$');
});

test('gatePatternOf returns null rather than guessing when the constant is gone', () => {
  assert.equal(gatePatternOf('const SOMETHING_ELSE = /x/;'), null);
});

test('a blind Gate 3 counts as still broken; a fixed one does not', () => {
  const blind = { exts: MJS_EXTS, gatePattern: /\.(ts|js)$/ };
  const fixed = { exts: MJS_EXTS, gatePattern: /\.(mjs|cjs|mts|cts|ts|js)$/ };
  assert.equal(stillBroken(REGRESSIONS, blind).length, 1);
  assert.equal(stillBroken(REGRESSIONS, fixed).length, 0);
});

test('the live xp-gate no longer has the blind spot this skill compensates for', (t) => {
  const { gatePattern, source } = readGatePattern();
  if (!gatePattern) {
    t.diagnostic(`live check SKIPPED: Gate 3 extension list not found at ${source}`);
    return;
  }
  const open = stillBroken(REGRESSIONS, { exts: MJS_EXTS, gatePattern });
  assert.deepEqual(
    open.map((r) => r.id),
    [],
    `still-open compensations: ${open.map((r) => `${r.id} via ${r.compensation}`).join(', ')} — ` +
      'upstream dropped .mjs again, so the two compensations are load-bearing now: ' +
      'confirm scripts/full-tree.mjs and the Gate 3 gray-box case both still fail a blind run',
  );
});

test('an unreadable common.ts reports "not found", never "fixed"', () => {
  const pkg = path.join(root, 'scripts', 'lib');
  const { gatePattern } = readGatePattern(pkg, () => {
    throw new Error('EACCES');
  });
  assert.equal(gatePattern, null);
});

test('the live check above actually has something to read', (t) => {
  // Guard against the previous test passing because xp-gate was not found and
  // `readGatePattern` politely returned null: "could not look" must be loud, and
  // must not be reported as "fixed". The path itself is asserted because a
  // caller-relative guess lands in the wrong tree for this skill's copies.
  //
  // SKIPPED, NOT FAILED, WHEN XP-GATE IS NOT INSTALLED. This test reads the LIVE
  // install, and CI checks out this repository alone -- there is no xp-gate to
  // read, so `source` is ''. Failing there asserted "this machine has xp-gate
  // installed", which is a property of the runner, not of the code; it went
  // green locally for a month and red on every CI run since the test was added
  // (measured 2026-12-15). The "could not look is loud" rule is kept by the
  // diagnostic, which still prints where it looked.
  const { gatePattern, source } = readGatePattern();
  if (!source) {
    t.diagnostic('live check SKIPPED: no xp-gate install found (CI checks out this repo alone)');
    return;
  }
  assert.ok(source.endsWith(path.join('xp-gate', 'gates', 'common.ts')), `unexpected path: ${source}`);
  assert.ok(gatePattern, `no Gate 3 extension list at ${source}; the live check measured nothing`);
});

test('gateSourcePath follows the installed package, wherever this copy lives', () => {
  assert.match(gateSourcePath('/fake/pkg'), /fake\/pkg\/gates\/common\.ts$/);
  assert.equal(gateSourcePath(''), '');
});

