import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseTier, parseStatus, planFor } from '../scripts/check.mjs';

/**
 * Issue #16: verification cost was independent of change size.
 *
 * MEASURED 2026-12-09: one round ran the full suite FOUR times (394 s) to
 * validate two small changes, two of those runs on a tree where nothing had
 * changed -- plus mutation 4x, audit 5x, hp-gate 6x.
 *
 * The point is NOT to verify less. It is to match the cost to the change: a
 * documentation edit needs no test run, and a change to a production module
 * always gets the full suite. The expensive gates (mutation 145 s, gray-box
 * audit) are the ones the tiers defer, not the unit tests.
 */

const tier = (files) => chooseTier(files).id;

test('documentation-only changes run nothing', () => {
  assert.equal(tier(['SKILL.md', 'CHANGELOG.md']), 'none');
  assert.deepEqual(planFor('none', ['SKILL.md']).commands, []);
});

test('a test-only change runs just the files that changed', () => {
  const files = ['tests/full-tree.test.mjs'];
  assert.equal(tier(files), 'tests');
  const plan = planFor('tests', files);
  assert.deepEqual(plan.commands, [['--test', 'tests/full-tree.test.mjs']]);
  assert.equal(plan.onlyTests, true, 'and not the whole suite');
});

test('a library change runs the full suite plus the whole-tree scan, and never mutation', () => {
  const files = ['scripts/lib/tools.mjs'];
  assert.equal(tier(files), 'lib');
  const commands = planFor('lib', files).commands;
  assert.deepEqual(commands[0], ['--test', 'all']);
  assert.ok(commands.some((c) => c.includes('scripts/full-tree.mjs')),
    'a library change must still get the whole-tree complexity scan');
  assert.equal(commands.some((c) => c.includes('scripts/mutation.mjs')), false,
    'mutation is 145 s and belongs to the release tier');
});

test('an entry-script change also runs the gray box, which carries the whole-tree scan', () => {
  const files = ['scripts/reinstall.mjs'];
  assert.equal(tier(files), 'entry');
  const commands = planFor('entry', files).commands;
  assert.ok(commands.some((c) => c.includes('scripts/audit.mjs')));
  // Layer 3 of `audit --gates` IS the whole-tree scan, so `entry` must not run
  // `full-tree.mjs` on top of it -- the same answer twice is not more verification.
  assert.equal(commands.some((c) => c.includes('scripts/full-tree.mjs')), false,
    'audit --gates already includes the whole-tree scan');
});

test('a change that mixes kinds takes the strictest tier', () => {
  // Choosing the cheapest matching tier would let a docs edit hide a library
  // change made in the same commit.
  assert.equal(tier(['SKILL.md', 'scripts/lib/tools.mjs']), 'lib');
  assert.equal(tier(['scripts/lib/tools.mjs', 'scripts/verify.mjs']), 'entry');
});

test('no change means nothing to check', () => {
  assert.equal(tier([]), 'none');
});

test('the tiers are ordered by cost, and only the last one mutates', () => {
  const order = ['none', 'tests', 'lib', 'entry'];
  const counts = order.map((id) => planFor(id, ['tests/a.test.mjs', 'scripts/lib/x.mjs']).commands.length);
  for (let i = 1; i < counts.length; i += 1) {
    assert.ok(counts[i] >= counts[i - 1], `${order[i]} must not run fewer checks than ${order[i - 1]}`);
  }
});

// ── the change set itself ──────────────────────────────────────────────────

/**
 * MEASURED 2026-12-15: `npm run check` died with
 * `ReferenceError: STATUS_PREFIX_LENGTH is not defined` on EVERY invocation that
 * reached `git status` -- the selector added in 2.1.1 sliced porcelain output by
 * a constant that was never defined.
 *
 * Nothing noticed for four releases because every test called `chooseTier` and
 * `planFor` with a HAND-WRITTEN file list, and `runOne`/`main` needed a real git
 * repository and were tested by nobody. `npm test` stayed green while the
 * advertised verification entry point threw.
 */

test('porcelain output loses its status columns', () => {
  // The crash above, as a value: `" M path"` is three characters of status and
  // one of path.
  assert.deepEqual(parseStatus(' M scripts/check.mjs\n?? tests/new.test.mjs\n', false), [
    'scripts/check.mjs',
    'tests/new.test.mjs',
  ]);
});

test('a rename reaches the tier as the file that EXISTS now', () => {
  // Sliced naively a rename line reads `docs/a.md -> scripts/lib/auth.mjs`,
  // which matches no tier rule and falls into "unclassifiable" -- for a change
  // that edits a library module.
  const files = parseStatus('R  docs/a.md -> scripts/lib/auth.mjs\n', false);
  assert.deepEqual(files, ['scripts/lib/auth.mjs']);
  assert.equal(chooseTier(files).id, 'lib');
});

test('names with spaces survive the slice', () => {
  assert.deepEqual(parseStatus('?? "docs/my notes.md"\n', false), ['"docs/my notes.md"']);
});

test('diff output needs no slice', () => {
  assert.deepEqual(parseStatus('scripts/check.mjs\ntests/new.test.mjs\n', true), [
    'scripts/check.mjs',
    'tests/new.test.mjs',
  ]);
});

test('empty output is empty, not one blank path', () => {
  assert.deepEqual(parseStatus('', false), []);
  assert.deepEqual(parseStatus('\n\n', false), []);
});
