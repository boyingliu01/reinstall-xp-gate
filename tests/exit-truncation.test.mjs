import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/**
 * A script that prints a large JSON document and then calls `process.exit()`
 * loses the tail of it when stdout is a PIPE.
 *
 * MEASURED 2026-12-10: `hp-gate.mjs --json` wrote 162,712 bytes. Through
 * `spawnSync(..., { encoding: 'utf8' })` the child exited with status 0 having
 * delivered 146,176 -- valid-looking output cut mid-key. `audit --gates` then
 * reported "output not parseable" and Layer 3 FAILED on a tree where lizard
 * found nothing wrong. Redirecting to a FILE worked, because the OS flushes it,
 * which is what made this look intermittent. (`hp-gate.mjs` itself has since
 * been deleted -- xp-gate#732 was fixed and the duplicate lizard runner went
 * with it -- but every remaining script still writes JSON to a pipe.)
 *
 * `process.exitCode` lets Node exit once stdout has drained, with the same
 * status. The guard is source-level on purpose: it needs no subprocess, so it
 * runs on every tier of `check.mjs` and on a CI runner with no xp-gate.
 */

const SCRIPTS = ['scripts/full-tree.mjs', 'scripts/audit.mjs', 'scripts/verify.mjs', 'scripts/coverage.mjs'];

for (const script of SCRIPTS) {
  test(`${script} does not truncate piped output with process.exit()`, () => {
    const src = fs.readFileSync(new URL(`../${script}`, import.meta.url), 'utf8');
    // Comment lines may mention the trap; strip them before looking.
    const code = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(code, /^\s*process\.exit\(/m,
      'use process.exitCode so a piped JSON document is delivered in full');
  });
}
