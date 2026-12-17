import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/**
 * `--no-check-tools`: the flag that skips the PAID half of stage 3.
 *
 * MEASURED 2026-12-17 (load 0.32-0.84): a cold `toolReport({checkBinaries:
 * true})` costs 10-16 s and issues seven network queries, while `upgradeAll`
 * over a toolchain that is already current costs 1 ms -- every lookup it needs
 * was already written into the run cache by the check immediately before it.
 * So `--no-upgrade-tools`, shipped in 2.2.0, skipped the free step and left the
 * expensive one running. This flag is what skips the expensive one.
 *
 * `reinstall.mjs` and `verify.mjs` both run top-level side effects and cannot
 * be imported (see `verify-freshness.test.mjs` for why that is not fixable), so
 * the wiring is pinned at the source level -- the same technique
 * `timeout-budgets.test.mjs` uses for the same reason.
 */

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const reinstall = read('scripts/reinstall.mjs');
const verify = read('scripts/verify.mjs');

test('reinstall exposes --no-check-tools', () => {
  assert.match(reinstall, /args\.includes\('--no-check-tools'\)/, 'the flag must exist');
});

test('the flag skips the check itself, not only the upgrade', () => {
  // This is the whole point. Guarding only `upgradeStage` would reproduce the
  // 2.2.0 mistake in mirror image: the ten-second lookup keeps running.
  assert.match(reinstall, /const toolRows = noCheckTools \? \[\] : await toolReport/,
    'stage 3 must not build tool rows when the check is skipped');
  assert.match(reinstall, /已跳过门禁工具的检查与升级/,
    'the operator must be told what was not done, in the stage that did not do it');
});

test('the upgrade stage stands down on the same flag', () => {
  // Otherwise `upgradeAll([])` would still print a summary line reading
  // "0 个已升级，0 个已是最新", which looks like a check that found nothing
  // to do rather than one that never ran.
  assert.match(reinstall, /if \(noCheckTools\) return \[\];/,
    'no summary for a stage that did not run');
});

test('the closing verify is told, so it does not re-buy the lookups', () => {
  // The seven queries are only free when THIS stage put them in the run cache.
  // Skipping the check here and letting verify run its own `toolReport` would
  // move the cost instead of removing it.
  assert.match(reinstall, /if \(noCheckTools\) reuse\.push\('--no-check-tools'\)/);
});

test('verify reports SKIP, never PASS, when nothing was compared', () => {
  assert.match(verify, /if \(quick \|\| noCheckTools\)/, 'both skip paths share one branch');
  assert.match(verify, /--no-check-tools 跳过：未核对门禁工具的存在性与最新版/,
    'the row must say which half was given up');
});

test('the dry-run hint names the flag that makes the run cheaper', () => {
  // A flag nobody is told about at the moment they choose how to run is a flag
  // that does not exist for the person reading the plan.
  assert.match(reinstall, /--no-check-tools 可连检查一起跳过/);
});
