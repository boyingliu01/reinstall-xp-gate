import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * A script that prints a large JSON document and then calls `process.exit()`
 * loses the tail of it when stdout is a PIPE.
 *
 * MEASURED 2026-12-10: `hp-gate.mjs --json` writes 162,712 bytes. Through
 * `spawnSync(..., { encoding: 'utf8' })` the child exited with status 0 having
 * delivered 146,176 -- valid-looking output cut mid-key. `audit --gates` then
 * reported "hp-gate output not parseable" and Layer 3 FAILED on a tree where
 * lizard found nothing wrong. Redirecting to a FILE worked, because the OS
 * flushes it, which is what made this look intermittent.
 *
 * `process.exitCode` lets Node exit once stdout has drained, with the same
 * status.
 */

const SCRIPTS = ['scripts/hp-gate.mjs', 'scripts/audit.mjs', 'scripts/verify.mjs', 'scripts/coverage.mjs'];

for (const script of SCRIPTS) {
  test(`${script} does not truncate piped output with process.exit()`, () => {
    const src = fs.readFileSync(new URL(`../${script}`, import.meta.url), 'utf8');
    // Comment lines may mention the trap; strip them before looking.
    const code = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(code, /^\s*process\.exit\(/m,
      'use process.exitCode so a piped JSON document is delivered in full');
  });
}

test('hp-gate --json through a pipe is complete and parseable', () => {
  // The regression itself, against the real script rather than its source.
  const root = new URL('..', import.meta.url).pathname;
  const r = spawnSync(process.execPath, ['scripts/hp-gate.mjs', '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(r.status, 0);
  const raw = String(r.stdout || '');
  assert.doesNotThrow(() => JSON.parse(raw), `output truncated at ${raw.length} bytes`);
});
