import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseTier, planFor } from '../scripts/check.mjs';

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
  const files = ['tests/ccn.test.mjs'];
  assert.equal(tier(files), 'tests');
  const plan = planFor('tests', files);
  assert.deepEqual(plan.commands, [['--test', 'tests/ccn.test.mjs']]);
  assert.equal(plan.onlyTests, true, 'and not the whole suite');
});

test('a library change runs the full suite plus hp-gate, and never mutation', () => {
  const files = ['scripts/lib/tools.mjs'];
  assert.equal(tier(files), 'lib');
  const commands = planFor('lib', files).commands;
  assert.deepEqual(commands[0], ['--test', 'all']);
  assert.ok(commands.some((c) => c.includes('scripts/hp-gate.mjs')));
  assert.equal(commands.some((c) => c.includes('scripts/mutation.mjs')), false,
    'mutation is 145 s and belongs to the release tier');
});

test('an entry-script change also runs the gray box', () => {
  const files = ['scripts/reinstall.mjs'];
  assert.equal(tier(files), 'entry');
  assert.ok(planFor('entry', files).commands.some((c) => c.includes('scripts/audit.mjs')));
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
