import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/**
 * Issue #9: `verify` counted "a newer release exists" as a fault.
 *
 * MEASURED 2026-12-09:
 *   doctor with its plugin-freshness probe needing the network : 6.7 s
 *   doctor with that probe cached (pure local work)             : 3.8-4.1 s
 *   everything in `verify` EXCEPT doctor                        : 0.199 s
 *
 * The fix that was REJECTED: cutting doctor short with a timeout. On a slow
 * machine that silently drops doctor's FAIL detail, which is the part worth
 * having. The fix that was kept: stop counting a freshness line as a fault.
 *
 * `verify.mjs` runs top-level side effects and cannot be imported, so the
 * predicate is pinned at the source level -- the same technique
 * `timeout-budgets.test.mjs` uses for the same reason.
 */

const src = fs.readFileSync(new URL('../scripts/verify.mjs', import.meta.url), 'utf8');

test('verify does not cut doctor short with a timeout', () => {
  // The rejected approach. If someone reintroduces a short budget, doctor's
  // FAIL detail would be dropped on a slow machine without anyone noticing.
  assert.doesNotMatch(src, /DOCTOR_OFFLINE_BUDGET_MS|OFFLINE_BUDGET/, 'no short doctor budget');
  assert.match(src, /xpJson\(\['doctor', '--json'\], \{ timeout: XP_GATE_SLOW_OP_TIMEOUT_MS \}\)/,
    'doctor must be given its full budget');
});

test('a freshness line is a named predicate, not an inline regex', () => {
  // Named so the decision can be read and changed in one place.
  assert.match(src, /function isFreshnessAdvisory\(/, 'the decision must be named');
  assert.match(src, /version freshness|latest \\d/i, 'it must recognise the freshness wording');
});

test('freshness findings are reported, never silently dropped', () => {
  // Dropping them would repeat the mistake the file already documents for
  // "doctor (not applicable)": ignoring a line must be visible.
  assert.match(src, /doctor \(freshness\)/, 'freshness must have its own row');
  assert.match(src, /不影响验收/, 'and must say it does not change the verdict');
});

test('--network restores the full, networked verdict', () => {
  assert.match(src, /const network = args\.includes\('--network'\)/, 'the flag must exist');
  assert.match(src, /if \(network\) add\('doctor \(freshness\)', 'WARN'/, 'and must raise it back to WARN');
});

// ---------------------------------------------------------------------------
// Issue #15: `reinstall --apply` ran doctor twice in one round.
//
// Stage 0 collects a baseline (which includes doctor) and the final stage calls
// `verify`, which runs doctor again. Measured 2026-12-09: doctor costs
// 3.8-6.7 s, so a reinstall paid for the same subprocess twice for the same
// reason. `--doctor-from` hands the baseline's doctor block to verify instead.
// ---------------------------------------------------------------------------

test('verify can reuse a doctor result instead of running it again', () => {
  assert.match(src, /--doctor-from/, 'the flag must exist');
  assert.match(src, /loadDoctorSnapshot/, 'and must read the baseline file');
  // Reuse must be visible: a result measured earlier is not a result measured now.
  assert.match(src, /doctor \(reused\)/, 'the reuse must be labelled in the report');
});

test('reinstall hands its own baseline to the final verify', () => {
  const reinstall = fs.readFileSync(new URL('../scripts/reinstall.mjs', import.meta.url), 'utf8');
  assert.match(reinstall, /--doctor-from/, 'reinstall must pass the flag');
  assert.match(reinstall, /baseline\.json/, 'pointing at the run it just made');
});

test('nothing is reused when the baseline is missing', () => {
  // A missing snapshot must fall back to a fresh doctor, not to an empty one:
  // an empty doctor would silently report a clean machine.
  const reinstall = fs.readFileSync(new URL('../scripts/reinstall.mjs', import.meta.url), 'utf8');
  assert.match(reinstall, /if \(!reuse\.length\) log\('没有 baseline\.json/, 'the fallback must be explicit');
});

test('a snapshot without a doctor block is reported, not treated as clean', () => {
  // "I could not reuse it" and "doctor found nothing" must not look the same.
  assert.match(src, /没有 doctor\.checks/, 'an unusable snapshot must say why');
  assert.match(src, /doctor \(reused\)[\s\S]{0,80}'FAIL'/, 'and must not silently pass');
});

test('self-copy check excludes the source checkout like parity does', () => {
  // ~/xp-gate/skills is the upstream repo, never an INSTALL_ROOTS target;
  // counting it made `reinstall-xp-gate copy` warn forever on a healthy install.
  assert.match(src, /const selfRoots = roots\.filter\(\(r\) => !r\.sourceCheckout\)/);
});
