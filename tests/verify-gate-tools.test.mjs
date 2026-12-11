import test from 'node:test';
import assert from 'node:assert/strict';

import { gateToolsVerdict } from '../scripts/lib/gate-tool-verdict.mjs';

/**
 * The `gate tools` row of `verify`, which is the only line in the report that
 * claims the toolchain is current.
 *
 * MEASURED DEFECT (2026-12-11): it said PASS on the one machine this project
 * runs on, while the row above it read `hadolint 2.15.1 -> 2.16.1`. The cause
 * was the issue #14 change: binary rows are `advisory`, and the verdict treated
 * "advisory" as "nothing to say" instead of "looked up, but not auto-installed".
 * A gate tool's version decides which rules its gate applies, so being behind is
 * a real finding here -- unlike the package's own freshness, which stays INFO.
 *
 * The verdict lives in `lib/` rather than in `verify.mjs` because that script
 * runs every check at module load: importing it from a test verified the whole
 * machine and failed the suite on the machine's real state (measured here
 * 2026-12-11, 42 s per import).
 */

/**
 * A report row, with only the fields the verdict reads.
 *
 * Two positional defaults keep this at CCN 1; five destructuring defaults in the
 * signature measured CCN 7 against this project's ceiling of 5.
 */
function row(name, extra = {}) {
  return { name, status: 'ok', version: '1.0.0', latest: '1.0.0', advisory: false, latestReason: '', ...extra };
}

test('nothing behind, nothing missing: PASS lists every installed version', () => {
  const [name, status, detail] = gateToolsVerdict([row('jscpd'), row('hadolint', { advisory: true })], 77);
  assert.equal(name, 'gate tools');
  assert.equal(status, 'PASS');
  assert.match(detail, /jscpd 1\.0\.0/);
  assert.match(detail, /hadolint 1\.0\.0/);
});

test('an advisory tool that is behind is a WARN, not a PASS', () => {
  // The silent pass itself. 'advisory' means "this skill does not auto-install
  // it", NOT "it is fine to run an old one".
  const [, status, detail] = gateToolsVerdict([
    row('jscpd'),
    row('hadolint', { version: '2.15.1', latest: '2.16.1', advisory: true }),
  ], 77);
  assert.equal(status, 'WARN');
  assert.match(detail, /hadolint 2\.15\.1->2\.16\.1/);
  assert.match(detail, /advisory/);
});

test('a behind tool is named even when its row still says ok', () => {
  // The report's own status field is about whether the COMPARISON completed,
  // which is not the same question as "is it current".
  const [, status, detail] = gateToolsVerdict([row('lizard', { version: '1.25.1', latest: '1.26.1' })], 77);
  assert.equal(status, 'WARN');
  assert.match(detail, /lizard 1\.25\.1->1\.26\.1/);
});

test('a missing tool is a FAIL, ahead of everything else', () => {
  const [, status, detail] = gateToolsVerdict([
    row('semgrep', { status: 'missing' }),
    row('hadolint', { version: '2.15.1', latest: '2.16.1', advisory: true }),
  ], 77);
  assert.equal(status, 'FAIL');
  assert.match(detail, /semgrep/);
});

test('a lookup that never answered is a WARN that names the reason', () => {
  const [, status, detail] = gateToolsVerdict([
    row('gitleaks', { status: 'unverified', latest: '', latestReason: 'GitHub 配额用尽（60/h）' }),
  ], 77);
  assert.equal(status, 'WARN');
  assert.match(detail, /无法判定最新版/);
  assert.match(detail, /配额用尽/);
});

test('a current tool with an unparseable banner is not "behind"', () => {
  // gitleaks prints "gitleaks version 8.30.1"; cmpVersion must not read that
  // as older-than-newest just because the strings differ.
  const [, status] = gateToolsVerdict([row('gitleaks', { version: 'gitleaks version 8.30.1', latest: '8.30.1' })], 77);
  assert.equal(status, 'PASS');
});

test('npx has no peer version and never counts as behind', () => {
  const [, status] = gateToolsVerdict([row('npx', { version: '11.20.0', latest: '' })], 77);
  assert.equal(status, 'PASS');
});

test('a current toolchain with 0 scanned source files is a WARN, not a PASS', () => {
  // MEASURED 2026-12-11: `verify --quick` said PASS while Gate 3 said
  // `SKIP (no changed .ts/.js files)` -- this repository is ESM, so the
  // complexity gate measured nothing. "All tools current" printed as PASS is
  // read as "the machine is verified".
  const [, status, detail] = gateToolsVerdict([row('jscpd'), row('hadolint', { advisory: true })], 0);
  assert.equal(status, 'WARN');
  assert.match(detail, /0 个源文件/);
});

test('an unasked coverage question is not a PASS either', () => {
  // `undefined` means nobody measured, which is not the same fact as "measured
  // something and it was clean". Failing closed keeps the row honest.
  const [, status] = gateToolsVerdict([row('jscpd')]);
  assert.equal(status, 'WARN');
});

test('the tool verdict keeps its row name', () => {
  // The row name is what `verify` passes to `add()`; a first version of that
  // call spread the tuple against an existing name and printed
  // `gate tools gate tools` with the explanation lost.
  const [name] = gateToolsVerdict([row('jscpd')], 77);
  assert.equal(name, 'gate tools');
});
