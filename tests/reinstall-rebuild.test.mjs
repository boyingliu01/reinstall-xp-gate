import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { needsRebuild } from '../scripts/reinstall.mjs';

/**
 * Issue #10: "reinstall" meant unconditional rebuild, even when nothing had
 * changed. Measured 2026-12-09: ~113 s of uninstall --purge, npm uninstall,
 * npm install, install --global, skill redistribution and plugin install whose
 * only possible outcome was reproducing the state it started from.
 *
 * The decision has to be conservative, because `--purge` DELETES the config
 * directory: it may only skip when it is certain the version already matches.
 * Every uncertain state falls through to the full rebuild.
 */

const v = (installedVersion, latestVersion, force = false) => needsRebuild({ installedVersion, latestVersion, force });

test('an exact version match skips the rebuild', () => {
  assert.equal(v('0.41.108', '0.41.108'), false);
});

test('a newer release triggers the full rebuild', () => {
  assert.equal(v('0.41.107', '0.41.108'), true);
});

test('an installed version AHEAD of latest still rebuilds', () => {
  // A local build or a yanked release: the disk does not match the registry, so
  // "they are different" is enough to rebuild. Skipping here would leave the
  // machine on a version nobody published.
  assert.equal(v('0.41.109', '0.41.108'), true);
});

test('an unknown latest version never skips', () => {
  // '' is "could not look it up", not "already current". Treating it as equal
  // would skip the rebuild on a machine that genuinely needs one -- and the
  // whole point of this change is to avoid destroying config needlessly.
  assert.equal(v('0.41.108', ''), true);
});

test('an uninstalled xp-gate never skips', () => {
  assert.equal(v('', '0.41.108'), true);
});

test('--force always rebuilds, whatever the versions say', () => {
  assert.equal(v('0.41.108', '0.41.108', true), true);
  assert.equal(v('', '', true), true);
});

test('reinstall exposes --force and reports what it skipped', () => {
  const src = fs.readFileSync(new URL('../scripts/reinstall.mjs', import.meta.url), 'utf8');
  assert.match(src, /args\.includes\('--force'\)/, 'the flag must exist');
  // A skip that is not explained cannot be distinguished from a bug.
  assert.match(src, /跳过破坏性重装/, 'the reason must be printed');
  assert.match(src, /--force 做一次全量重装/, 'and the escape hatch must be named');
});
