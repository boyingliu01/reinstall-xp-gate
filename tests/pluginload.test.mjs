import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  pluginLoadVerdict, loadStatus, isHmrEnabled, startTimeMs, readRuntimeState,
} from '../scripts/lib/pluginload.mjs';

/**
 * There is no API for "which plugin version is the process running" (checked
 * 2026-12-04: the only plugin-manager route serves images, ESM is not mmapped,
 * the inspector is off). These pin the weaker question the filesystem CAN
 * answer -- could the running process have loaded the files on disk -- so the
 * check never claims a version it did not observe.
 */

const T = 1_000_000;

test('a plugin written before the process started is loaded', () => {
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T - 1000, hmrEnabled: false });
  assert.equal(r.verdict, 'loaded');
  assert.equal(loadStatus(r.verdict), 'PASS');
});

test('a plugin written after start with HMR on is hot-swappable, never asserted as loaded', () => {
  // Measured 2026-12-07: `dsh plugin add` bumped the package, HMR was on, and the
  // running plugin still reported the OLD version -- dsh-hmr reloads on profile
  // recomposition, and the bundles list had not changed. Reporting this as PASS
  // was false confidence, so it is a WARN now.
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T + 1000, hmrEnabled: true });
  assert.equal(r.verdict, 'hot-swappable');
  assert.notEqual(r.verdict, 'loaded', 'must not claim the new version is running');
  assert.equal(loadStatus(r.verdict), 'WARN', 'unobserved reload must not read as success');
  assert.match(r.detail, /重新组合/, 'detail must name the actual trigger');
  assert.match(r.detail, /delphi-review/, 'detail must say how to confirm');
});

test('a plugin written after start without HMR needs a restart', () => {
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: T + 1000, hmrEnabled: false });
  assert.equal(r.verdict, 'stale-needs-restart');
  assert.equal(loadStatus(r.verdict), 'FAIL');
});

test('missing timestamps degrade to unknown, never to a pass', () => {
  for (const input of [
    { startedAt: 0, pluginMtime: T, hmrEnabled: true },
    { startedAt: T, pluginMtime: 0, hmrEnabled: true },
  ]) {
    const r = pluginLoadVerdict(input);
    assert.equal(r.verdict, 'unknown');
    assert.notEqual(loadStatus(r.verdict), 'PASS');
  }
});

test('equal timestamps count as loaded (install and start in the same instant)', () => {
  assert.equal(pluginLoadVerdict({ startedAt: T, pluginMtime: T, hmrEnabled: false }).verdict, 'loaded');
});

test('HMR follows the profile-context default for a web host', () => {
  // dsh-base: disabled: !!js "!ctx.get('profileContext')"
  assert.equal(isHmrEnabled({ cmdline: 'node dsh web --no-open', profilePatch: '' }), true);
  assert.equal(isHmrEnabled({ cmdline: 'node dsh run', profilePatch: '' }), false);
});

test('an explicit profile override wins over the default', () => {
  const off = '  - id: hmr\n    disabled: true\n';
  const on = '  - id: hmr\n    disabled: false\n';
  assert.equal(isHmrEnabled({ cmdline: 'node dsh web', profilePatch: off }), false);
  assert.equal(isHmrEnabled({ cmdline: 'node dsh run', profilePatch: on }), true);
});

test('startTimeMs returns 0 instead of throwing when the process is gone', () => {
  const read = () => { throw new Error('ENOENT'); };
  assert.equal(startTimeMs('999999', read, 100), 0);
});

test('readRuntimeState degrades to empty when web.pid is missing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtstate-'));
  try {
    const st = readRuntimeState({ home: tmp, readFileSync: fs.readFileSync });
    assert.equal(st.pid, '');
    assert.equal(st.startedAt, 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('startTimeMs parses a real /proc entry', () => {
  // Field 22 of this very process: proves the parser against live data.
  const ms = startTimeMs(String(process.pid), fs.readFileSync, 100);
  assert.ok(ms > 0, 'must resolve a real process start');
  assert.ok(ms <= Date.now(), 'start cannot be in the future');
});

// ---------------------------------------------------------------------------
// Issue #11: the same pid reported WARN then PASS between two runs.
//
// Measured 2026-12-09, verbatim from the session log:
//   WARN dsh plugin loaded  pid 1334520: 插件晚于进程启动…
//   PASS dsh plugin loaded  pid 1334520: 插件写入早于进程启动…
//
// Root cause: the two readings measured DIFFERENT things. `dsh plugin` (the
// version check) reads `.../dsh-plugin-xp-gate/package.json`; `dsh plugin
// loaded` compared the plugin DIRECTORY's mtime against the process start. A
// pnpm store hardlink keeps the original timestamp, so the directory can look
// much older than the package.json inside it -- and the verdict flips with the
// target, not with the facts.
//
// There is one truth here: package.json is the file that changes with a
// version, so it is the one measurement, in both places.
// ---------------------------------------------------------------------------

test('a directory mtime older than the process does not overrule a newer package.json', () => {
  // The exact fixture from the issue: start = T, package.json = T + 1h,
  // directory = T - 1h. Only the package.json reading is used, so the verdict
  // must be "the disk changed after the process started", every time.
  const T = 1_000_000_000_000;
  const packageJsonMtime = T + 60 * 60 * 1000;
  const directoryMtime = T - 60 * 60 * 1000;
  const r = pluginLoadVerdict({ startedAt: T, pluginMtime: packageJsonMtime, hmrEnabled: false });
  assert.equal(r.verdict, 'stale-needs-restart', 'a newer package.json means a restart is needed');
  assert.notEqual(r.verdict, 'loaded', 'and the stale directory mtime must not win');
  // The directory mtime is not part of the decision at all.
  assert.equal(pluginLoadVerdict({ startedAt: T, pluginMtime: directoryMtime, hmrEnabled: false }).verdict, 'loaded',
    'the directory reading would have said the opposite -- which is why it is not what is measured');
});

test('the same inputs always produce the same verdict', () => {
  // The minimal reproduction from the issue: two calls, one pid, one answer.
  const input = { startedAt: 1_000_000_000_000, pluginMtime: 1_000_003_600_000, hmrEnabled: true };
  const first = pluginLoadVerdict({ ...input });
  const second = pluginLoadVerdict({ ...input });
  assert.deepEqual(first, second);
});

test('an unreadable /proc degrades to unknown, never to loaded', () => {
  // Non-Linux, or no permission to read /proc: 0 is what readRuntimeState
  // returns, and "unknown" must not be reachable as a PASS.
  const r = pluginLoadVerdict({ startedAt: 0, pluginMtime: 1_000_000_000_000, hmrEnabled: true });
  assert.equal(r.verdict, 'unknown');
  assert.notEqual(loadStatus(r.verdict), 'PASS');
});
