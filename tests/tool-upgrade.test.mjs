import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  upgradeLatestFor,
  upgradeChecked,
  upgradeAll,
  installBinary,
  fetchBinary,
  fetchFile,
  extractMember,
} from '../scripts/lib/tool-upgrade.mjs';

/**
 * The upgrade pass, and the property it exists for: "reinstall leaves every
 * gate tool on the newest release it can reach".
 *
 * WHY THIS FILE EXISTS (measured 2026-12-10, reversed 2026-12-11)
 * ---------------------------------------------------------------
 * A performance round measured the DOWNLOAD of one release (206 s for hadolint
 * at 20-50 KB/s), concluded "binary tools are advisory", and left the upgrade
 * opt-in. Result: a default reinstall upgraded nothing, and the run got faster
 * because it stopped doing the work -- not because the work got cheaper. 377
 * tests stayed green through all of it, because none of them asked "does a
 * default run upgrade?".
 *
 * So these tests drive the upgrade itself, not the report:
 *   - every kind is looked up, including the rows the report calls advisory;
 *   - a lookup that fails is NOT reported as current;
 *   - an installer that fails is reported as failed, with its exit code;
 *   - nothing is downloaded when nothing is newer, and nothing is spawned for a
 *     tool this skill refuses to install (jq).
 *
 * Every seam is injected. Nothing here runs `npm install -g`, `pip install -U`,
 * `curl`, or touches a PATH directory.
 */

/** A spawnSync-shaped result. */
function ok(stdout = '') {
  return { status: 0, stdout, stderr: '', signal: null, pid: 1 };
}

function fail(status = 1) {
  return { status, stdout: '', stderr: 'boom', signal: null, pid: 1 };
}

// ── which newest version ────────────────────────────────────────────────────

test('a binary row is looked up even when the report calls it advisory', async () => {
  // The report skips advisory rows on purpose (#14). Upgrading must not: the
  // operator's requirement is about what gets installed, not about what gets
  // printed.
  const asked = [];
  const found = await upgradeLatestFor(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', advisory: true, version: '2.15.1' },
    { githubLatestDetail: async (repo) => { asked.push(repo); return { version: '2.16.1', reason: '', raw: 'v2.16.1' }; } },
  );
  assert.deepEqual(asked, ['hadolint/hadolint']);
  assert.equal(found.version, '2.16.1');
  // The RAW tag travels with the answer: the installer builds a release URL
  // from it, and `2.16.1` 404s where `v2.16.1` is the published tag.
  assert.equal(found.raw, 'v2.16.1');
});

test('pip, npm and binary rows each ask their own source', async () => {
  const seen = [];
  const deps = {
    pipLatest: async (pkg) => { seen.push(`pip:${pkg}`); return '2.0.0'; },
    lookup: async (row) => { seen.push(`npm:${row.pkg}`); return '5.0.0'; },
    githubLatestDetail: async (repo) => { seen.push(`gh:${repo}`); return { version: '8.30.1' }; },
  };
  const pip = await upgradeLatestFor({ name: 'lizard', kind: 'pip', pkg: 'lizard' }, deps);
  const npm = await upgradeLatestFor({ name: 'jscpd', kind: 'npm', pkg: 'jscpd' }, deps);
  const bin = await upgradeLatestFor({ name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks' }, deps);
  assert.deepEqual(seen, ['pip:lizard', 'npm:jscpd', 'gh:gitleaks/gitleaks']);
  assert.deepEqual([pip.version, npm.version, bin.version], ['2.0.0', '5.0.0', '8.30.1']);
});

test('a lookup that cannot answer names its reason instead of inventing a version', async () => {
  const why = 'GitHub 配额用尽（60/h，重置于 18:12）';
  const found = await upgradeLatestFor(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint' },
    { githubLatestDetail: async () => ({ version: '', reason: why }) },
  );
  assert.equal(found.version, '');
  assert.equal(found.reason, why);
});

test('a tool with no package and no repository says so, not "network failed"', async () => {
  const found = await upgradeLatestFor({ name: 'mystery', kind: 'binary' }, {});
  assert.equal(found.version, '');
  assert.match(found.reason, /包名|仓库/);
});

// ── the decision ────────────────────────────────────────────────────────────

test('a tool that is behind is upgraded, and the result says from -> to', async () => {
  const calls = [];
  const r = await upgradeChecked(
    { name: 'jscpd', kind: 'npm', pkg: 'jscpd', version: '5.4.2' },
    {
      upgradeLatestFor: async () => ({ version: '5.4.3', reason: '' }),
      upgradeTool: (row) => { calls.push(row); return 0; },
    },
  );
  assert.equal(r.status, 'upgraded');
  assert.equal(r.from, '5.4.2');
  assert.equal(r.to, '5.4.3');
  assert.equal(calls.length, 1, 'the installer must run exactly once');
  assert.equal(calls[0].latest, '5.4.3');
});

test('a tool that is already current is not installed again', async () => {
  let installed = 0;
  const r = await upgradeChecked(
    { name: 'jscpd', kind: 'npm', pkg: 'jscpd', version: '5.4.3' },
    { upgradeLatestFor: async () => ({ version: '5.4.3' }), upgradeTool: () => { installed += 1; return 0; } },
  );
  assert.equal(r.status, 'current');
  assert.equal(installed, 0, 'an equal version must not trigger a reinstall');
});

test('an installer that fails is reported failed, keeping its exit code', async () => {
  // "Started an upgrade" and "is on the newest version" are different claims.
  const r = await upgradeChecked(
    { name: 'lizard', kind: 'pip', pkg: 'lizard', version: '1.25.1' },
    { upgradeLatestFor: async () => ({ version: '1.26.1' }), upgradeTool: () => 7 },
  );
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 7);
  assert.equal(r.ok, false);
});

test('a failed lookup is failed, never current', async () => {
  // The silent pass this project keeps finding: certifying a tool on the
  // strength of a call that never answered. This injects the LOOKUP, not
  // `upgradeLatestFor`, because the wrapper owns no seam of its own -- a first
  // version of this test injected the wrapper, which the code ignores, and the
  // installBinary stub fired.
  const r = await upgradeChecked(
    { name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks', version: '8.18.2' },
    {
      githubLatestDetail: async () => ({ version: '', reason: '网络不可达' }),
      installBinary: () => { throw new Error('must not install'); },
    },
  );
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, '网络不可达');
});

test('upgradeAll reports every tool once, in table order', async () => {
  const rows = [
    { name: 'a', kind: 'npm', pkg: 'a', version: '1.0.0' },
    { name: 'b', kind: 'pip', pkg: 'b', version: '2.0.0' },
    { name: 'c', kind: 'binary', repo: 'x/y', version: '3.0.0' },
  ];
  // One lookup seam for all three kinds, each answering "you are current".
  const deps = {
    lookup: async (row) => row.version,
    pipLatest: async () => '2.0.0',
    githubLatestDetail: async () => ({ version: '3.0.0' }),
    upgradeTool: () => { throw new Error('nothing to upgrade, nothing may be installed'); },
    installBinary: () => { throw new Error('nothing to upgrade, nothing may be installed'); },
  };
  const results = await upgradeAll(rows, deps);
  assert.deepEqual(results.map((r) => r.name), ['a', 'b', 'c']);
  assert.ok(results.every((r) => r.status === 'current'));
});

test('an injected seam is never replaced by the real one on the way down', async () => {
  // REGRESSION, measured 2026-12-11 the hard way: `upgradeAll` merged the seams
  // and handed them to `upgradeChecked`, which resolved ITS OWN defaults over
  // them -- so four tests quietly downloaded gitleaks from GitHub instead of
  // using their stub. The seam has to survive every layer.
  const asked = [];
  // The row must report an INSTALLED version to compare against, exactly as a
  // real `toolReport` row does; comparing an empty version is never "behind"
  // (see `regression: a current binary is current, not perpetually behind`
  // below, which caught this test's first version being wrong).
  const rows = [{ name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks', version: 'gitleaks version 8.18.2' }];
  const results = await upgradeAll(rows, {
    // A stale answer, so the install path is reached too: the injected
    // installer must be the one called, or this would download 8 MB.
    githubLatestDetail: async (repo) => { asked.push(repo); return { version: '8.30.1', raw: 'v8.30.1' }; },
    installBinary: () => { asked.push('installed'); return { ok: true, how: 'release' }; },
  });
  assert.deepEqual(asked, ['gitleaks/gitleaks', 'installed']);
  assert.equal(results[0].status, 'upgraded');
});

// ── binary installs ─────────────────────────────────────────────────────────

/** A temp directory that a test owns entirely. */
function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tool-upgrade-'));
}

test('jq is refused: this skill never overwrites a distro binary', () => {
  // jq is apt's, the report calls it an existence check, and an upgrade from a
  // release asset is not something anyone asked for.
  let spawned = 0;
  const r = installBinary(
    { name: 'jq', kind: 'binary', repo: 'jqlang/jq' },
    'jq-1.9.0',
    { which: () => '/usr/bin/jq', run: () => { spawned += 1; return ok(); }, log: () => { } },
  );
  assert.equal(r.ok, false);
  assert.equal(r.how, 'manual');
  assert.equal(spawned, 0, 'nothing may be downloaded for a tool it refuses');
});

test('a binary that is not installed is a redirect to install-tools, not a download', () => {
  let spawned = 0;
  const r = installBinary(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint' },
    'v2.16.1',
    { which: () => '', run: () => { spawned += 1; return ok(); }, log: () => { } },
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /install-tools/);
  assert.equal(spawned, 0);
});

test('a failed download leaves the installed tool untouched', () => {
  const dir = tmp();
  const target = path.join(dir, 'hadolint');
  fs.writeFileSync(target, 'OLD', { mode: 0o755 });
  const r = installBinary(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint' },
    'v2.16.1',
    {
      which: () => target,
      run: () => fail(22),
      log: () => { },
    },
  );
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD', 'the old binary must survive');
});

test('a downloaded plain binary replaces the installed one, executable', () => {
  const dir = tmp();
  const target = path.join(dir, 'hadolint');
  fs.writeFileSync(target, 'OLD', { mode: 0o755 });
  const run_ = (cmd, args) => {
    // Stand in for curl: write the "download" to the -o destination.
    const dest = args[args.indexOf('-o') + 1];
    fs.writeFileSync(dest, 'NEW BINARY');
    return ok();
  };
  const r = installBinary(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint' },
    'v2.16.1',
    { which: () => target, run: run_, log: () => { } },
  );
  assert.equal(r.ok, true);
  assert.equal(r.how, 'release');
  assert.equal(fs.readFileSync(target, 'utf8'), 'NEW BINARY');
  assert.ok(fs.statSync(target).mode & 0o100, 'must stay executable');
});

test('the asset URL matches the published naming, so the download is not a 404', () => {
  // Checked against the real release pages 2026-12-11: hadolint publishes
  // `hadolint-linux-x86_64` (dash, full arch name) and gitleaks publishes
  // `gitleaks_<version>_linux_x64.tar.gz` (underscore, short arch name). Mixing
  // the two conventions produces a URL that looks right and 404s.
  const seen = [];
  const run_ = (cmd, args) => {
    seen.push(args.join(' '));
    fs.writeFileSync(args[args.indexOf('-o') + 1], 'x');
    return ok();
  };
  const dir = tmp();
  installBinary({ name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint' }, 'v2.16.1',
    { which: () => path.join(dir, 'hadolint'), run: run_, log: () => { } });
  if (process.platform === 'linux' && process.arch === 'x64') {
    assert.match(seen[0], /hadolint\/releases\/download\/v2\.16\.1\/hadolint-linux-x86_64$/);
  }
  if (process.platform !== 'win32') {
    seen.length = 0;
    installBinary({ name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks' }, 'v8.30.1',
      { which: () => path.join(dir, 'gitleaks'), run: run_, log: () => { }, extract: () => '' });
    assert.match(seen[0], /gitleaks_\d+\.\d+\.\d+_/);
    assert.match(seen[0], /\.tar\.gz -o|\.tar\.gz$/);
  }
});

test('a tarball asset is unpacked and its leftover archive removed', () => {
  const dir = tmp();
  const target = path.join(dir, 'gitleaks');
  fs.writeFileSync(target, 'OLD');
  const r = fetchBinary(
    { name: 'gitleaks', kind: 'binary' },
    'https://example.invalid/gitleaks.tar.gz',
    target,
    { archiveMember: 'gitleaks' },
    {
      log: () => { },
      fetchFile: (url, dest) => { fs.writeFileSync(dest, 'TGZ'); return { ok: true, code: 0 }; },
      extract: (archive, member, dest) => { fs.writeFileSync(dest, 'NEW'); return dest; },
    },
  );
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'NEW');
  assert.deepEqual(fs.readdirSync(dir), ['gitleaks'], 'no .tar.gz or staging file may be left behind');
});

test('an archive without the expected member is a failure, not an empty install', () => {
  const dir = tmp();
  const target = path.join(dir, 'gitleaks');
  fs.writeFileSync(target, 'OLD');
  const r = fetchBinary({ name: 'gitleaks', kind: 'binary' }, 'https://example.invalid/x.tar.gz', target,
    { archiveMember: 'gitleaks' },
    {
      log: () => { },
      fetchFile: (url, dest) => { fs.writeFileSync(dest, 'TGZ'); return { ok: true, code: 0 }; },
      extract: () => '',
    });
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD');
});

test('fetchFile reports the curl exit code and removes a partial file', () => {
  const dir = tmp();
  const dest = path.join(dir, 'partial');
  const r = fetchFile('https://example.invalid/x', dest, { run: () => fail(28) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 28);
  assert.equal(fs.existsSync(dest), false, 'a truncated download must not be left at the path');
});

test('extractMember writes the member out as executable', () => {
  const dir = tmp();
  const dest = path.join(dir, 'gitleaks');
  const got = extractMember('/nonexistent.tar.gz', 'gitleaks', dest, { run: () => ok('BINARY') });
  assert.equal(got, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'BINARY');
  assert.ok(fs.statSync(dest).mode & 0o100);
});

test('extractMember answers "" when tar fails', () => {
  assert.equal(extractMember('/x.tar.gz', 'gitleaks', path.join(tmp(), 'g'), { run: () => fail(2) }), '');
});

// ---------------------------------------------------------------------------
// Regressions measured 2026-12-11, while reversing the "upgrade is optional"
// change. Each one was a real wrong answer on this machine, not a hypothetical.
// ---------------------------------------------------------------------------

test('regression: a current binary is current, not perpetually behind', () => {
  // gitleaks' row keeps the banner "gitleaks version 8.30.1". The first version
  // of the behind-check compared THAT against a parsed "8.30.1", read it as
  // "not ahead", and then treating every binary as current would have been the
  // opposite bug; the comparison has to parse the banner.
  return upgradeChecked(
    { name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks', version: 'gitleaks version 8.30.1' },
    { githubLatestDetail: async () => ({ version: '8.30.1' }), installBinary: () => { throw new Error('must not install'); } },
  ).then((r) => assert.equal(r.status, 'current'));
});

test('regression: a behind binary IS behind, banner or not', () => {
  return upgradeChecked(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', version: 'Haskell Dockerfile Linter 2.15.1' },
    {
      githubLatestDetail: async () => ({ version: '2.16.1', raw: 'v2.16.1' }),
      installBinary: (row, tag) => ({ ok: tag === 'v2.16.1', how: 'release' }),
    },
  ).then((r) => {
    assert.equal(r.status, 'upgraded');
    assert.equal(r.to, '2.16.1');
  });
});

test('regression: the installer is handed the RAW tag, not the parsed version', () => {
  // Measured 2026-12-11: the first implementation passed `2.16.1` to the
  // downloader, and hadolint only publishes `v2.16.1` -- a 404 that the report
  // would have shown as "download failed", i.e. as a network problem.
  let got = '';
  return upgradeChecked(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', version: '2.15.1' },
    {
      githubLatestDetail: async () => ({ version: '2.16.1', raw: 'v2.16.1' }),
      installBinary: (row, tag) => { got = tag; return { ok: true, how: 'release' }; },
    },
  ).then(() => assert.equal(got, 'v2.16.1'));
});

test('a dry-run plans the upgrade and installs nothing', () => {
  // `reinstall.mjs` without `--apply` is the DEFAULT mode and must change
  // nothing -- including not downloading a 56 MB release to "check" it.
  let installed = 0;
  return upgradeChecked(
    { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', version: '2.15.1' },
    {
      dryRun: true,
      githubLatestDetail: async () => ({ version: '2.16.1', raw: 'v2.16.1' }),
      installBinary: () => { installed += 1; return { ok: true }; },
    },
  ).then((r) => {
    assert.equal(r.status, 'planned');
    assert.equal(r.to, '2.16.1');
    assert.equal(installed, 0);
  });
});

test('a dry-run still reports what is already current as current', () => {
  return upgradeChecked({ name: 'jscpd', kind: 'npm', pkg: 'jscpd', version: '5.4.3' }, {
    dryRun: true,
    lookup: async () => '5.4.3',
  }).then((r) => assert.equal(r.status, 'current'));
});

test('npx is skipped by name, not reported as a failed lookup', () => {
  return upgradeChecked({ name: 'npx', kind: 'node', version: '11.20.0' }, {}).then((r) => {
    assert.equal(r.status, 'not-upgradable');
    assert.equal(r.ok, true, 'a tool this skill cannot upgrade is not a failure of the run');
    assert.match(r.reason, /node/);
  });
});

test('a failed lookup is failed with a non-zero ok, so the caller can WARN', () => {
  return upgradeChecked(
    { name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks', version: '8.30.1' },
    { githubLatestDetail: async () => ({ version: '', reason: '网络不可达（GFW?）' }) },
  ).then((r) => {
    assert.equal(r.status, 'failed');
    assert.equal(r.ok, false);
  });
});

test('regression: the release tag survives the real probe layers', () => {
  // MEASURED 2026-12-11, on a real `reinstall --apply`: the upgrade downloaded
  // /releases/download/2.16.1/... and got a 404, because `githubRelease` and
  // `githubLatestDetail` each dropped the raw tag on the way up. The unit tests
  // above inject those layers, so they could not see it -- this one drives the
  // REAL `upgradeLatestFor` with only the GitHub channel faked.
  const tag = 'v2.16.1';
  const rows = [{ name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', version: '2.15.1' }];
  return upgradeChecked(rows[0], {
    githubLatestDetail: (repo) => import('../scripts/lib/probes.mjs')
      .then((p) => p.githubLatestDetail(repo, { fetchImpl: fakeReleaseFetch(tag) })),
    installBinary: (row, got) => ({ ok: got === tag, how: 'release' }),
  }).then((r) => assert.equal(r.status, 'upgraded', `installer got the wrong tag (${r.status})`));
});

/** A `fetch` that answers the releases API with `tag_name: tag`. */
function fakeReleaseFetch(tag) {
  return async () => ({ ok: true, json: async () => ({ tag_name: tag }) });
}
