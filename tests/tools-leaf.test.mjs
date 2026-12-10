import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { tmpDir } from './fixtures.mjs';

import { pythonBin } from '../scripts/lib/interpreter.mjs';

import {
  npmLatest,
  pipShowVersion,
  pipLatest,
  fetchJsonVersion,
  pypiLatest,
  githubLatest,
  pipProbe,
  detect,
  latestFor,
} from '../scripts/lib/tools.mjs';

// The leaf probes behind toolReport: each one talks to a package manager or an
// HTTP endpoint. They are covered here directly because their only failure mode
// is a silent '' -- an unavailable lookup that would otherwise be indistinguishable
// from "this tool is current".

function ok(stdout = '') {
  return { status: 0, stdout, stderr: '', signal: null, pid: 1 };
}

function fail(status = 1, stdout = '') {
  return { status, stdout, stderr: 'boom', signal: null, pid: 1 };
}

/** A fetch stand-in returning `body` as JSON, or a non-ok response. */
function fakeFetch(body, { okStatus = true } = {}) {
  return async () => ({
    ok: okStatus,
    json: async () => body,
  });
}

// ── npmLatest ────────────────────────────────────────────────────────────────

test('npmLatest trims the version npm prints', () => {
  // The real `runNpm` output ends with a newline (measured on this machine:
  // "5.4.3\n"). Without the trim every version comparison carries it.
  assert.equal(npmLatest('jscpd', () => ok('5.4.3\n')), '5.4.3');
});

test('npmLatest returns empty when npm exits non-zero', () => {
  assert.equal(npmLatest('gone', () => fail(1, '5.4.3\n')), '');
});

test('npmLatest asks npm for the bare version, not the full packument', () => {
  const calls = [];
  npmLatest('jscpd', (args) => { calls.push(args); return ok('5.4.3'); });
  // `--prefer-online` is required (see the stale-cache case below); it does not
  // widen the response -- the intent is still "version only, not the packument".
  assert.deepEqual(calls[0], ['view', 'jscpd', 'version', '--prefer-online']);
  assert.ok(!calls[0].includes('versions'), 'must not request the full packument');
  assert.ok(!calls[0].includes('time'), 'must not request the publish timeline');
});

test('npmLatest bypasses the local cache so a stale answer cannot masquerade as current', () => {
  // Measured twice on 2026-11-27: 0.39.0 then 0.39.1 were published, `npm view
  // ... version` kept answering the previous version, and the release was
  // written off as "not published yet". `npm cache clean --force` flipped the
  // same command to the new version; the registry JSON agreed with the cleaned
  // cache. A version probe that trusts the cache is wrong in BOTH directions
  // ("already latest" and "update available"), so the flag is not optional.
  const calls = [];
  npmLatest('jscpd', (args) => { calls.push(args); return ok('5.4.3'); });
  assert.ok(calls[0].includes('--prefer-online'), `npm view must bypass the cache, got: ${calls[0].join(' ')}`);
});

// ── pythonBin ────────────────────────────────────────────────────────────────

test('pythonBin returns the first interpreter that resolves', () => {
  const tried = [];
  const found = pythonBin((name) => {
    tried.push(name);
    return name === 'python3' ? '/usr/bin/python3' : '';
  });
  assert.equal(found, '/usr/bin/python3');
  // 'py' is the Windows launcher: it must not be tried once one resolved.
  assert.deepEqual(tried, ['python', 'python3']);
});

test('pythonBin tries the Windows launcher last', () => {
  const tried = [];
  const found = pythonBin((name) => { tried.push(name); return ''; });
  assert.equal(found, '');
  assert.deepEqual(tried, ['python', 'python3', 'py']);
});

// ── pipShowVersion ───────────────────────────────────────────────────────────

test('pipShowVersion reads the Version: line from pip show', () => {
  const v = pipShowVersion('lizard', () => '/usr/bin/python3', () => ok('Name: lizard\nVersion: 1.17.10\nSummary: x\n'));
  assert.equal(v, '1.17.10');
});

test('pipShowVersion returns empty when no interpreter is available', () => {
  let spawned = false;
  const v = pipShowVersion('lizard', () => '', () => { spawned = true; return ok(''); });
  assert.equal(v, '');
  assert.equal(spawned, false);
});

test('pipShowVersion returns empty when pip exits non-zero', () => {
  assert.equal(pipShowVersion('gone', () => '/usr/bin/python3', () => fail(1, 'Version: 9.9.9\n')), '');
});

test('pipShowVersion returns empty when the output has no Version line', () => {
  assert.equal(pipShowVersion('x', () => '/usr/bin/python3', () => ok('WARNING: Package(s) not found\n')), '');
});

// ── pipLatest ────────────────────────────────────────────────────────────────

test('pipLatest prefers the short `pip index versions` response', async () => {
  let fellBack = false;
  const v = await pipLatest('lizard', {
    pythonBin: () => '/usr/bin/python3',
    run: () => ok('lizard (1.17.10)\nAvailable versions: 1.17.10, 1.17.9\n'),
    pypiLatest: async () => { fellBack = true; return '9.9.9'; },
  });
  assert.equal(v, '1.17.10');
  assert.equal(fellBack, false, 'must not hit PyPI when pip answered');
});

test('pipLatest falls back to PyPI when pip index fails', async () => {
  // checkov's PyPI JSON is tens of MB and does not finish in 8 s, so `pip index`
  // is tried first; the fallback must still fire when it is unavailable.
  const v = await pipLatest('checkov', {
    pythonBin: () => '/usr/bin/python3',
    run: () => fail(1),
    pypiLatest: async () => '3.2.1',
  });
  assert.equal(v, '3.2.1');
});

test('pipLatest falls back to PyPI when no interpreter resolves', async () => {
  const v = await pipLatest('checkov', {
    pythonBin: () => '',
    pypiLatest: async () => '3.2.1',
  });
  assert.equal(v, '3.2.1');
});

test('pipLatest falls back when pip output has no version in parentheses', async () => {
  const v = await pipLatest('lizard', {
    pythonBin: () => '/usr/bin/python3',
    run: () => ok('ERROR: No matching distribution\n'),
    pypiLatest: async () => '2.0.0',
  });
  assert.equal(v, '2.0.0');
});

// ── fetchJsonVersion ─────────────────────────────────────────────────────────

test('fetchJsonVersion returns the parsed body on success', async () => {
  const body = { info: { version: '1.2.3' } };
  assert.deepEqual(await fetchJsonVersion('https://example.test/x', 1000, fakeFetch(body)), body);
});

test('fetchJsonVersion returns null on a non-ok response', async () => {
  assert.equal(await fetchJsonVersion('https://example.test/x', 1000, fakeFetch({}, { okStatus: false })), null);
});

test('fetchJsonVersion returns null instead of throwing on a network error', async () => {
  // An offline machine or a DNS failure must degrade to "unverified", never
  // crash the whole reinstall run.
  const throwing = async () => { throw new Error('ENOTFOUND'); };
  assert.equal(await fetchJsonVersion('https://example.test/x', 1000, throwing), null);
});

test('fetchJsonVersion returns null when the body is not JSON', async () => {
  const badJson = async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } });
  assert.equal(await fetchJsonVersion('https://example.test/x', 1000, badJson), null);
});

// ── pypiLatest / githubLatest ────────────────────────────────────────────────

test('pypiLatest reads info.version', async () => {
  assert.equal(await pypiLatest('lizard', fakeFetch({ info: { version: '1.17.10' } })), '1.17.10');
});

test('pypiLatest tolerates a payload without info', async () => {
  assert.equal(await pypiLatest('lizard', fakeFetch({})), '');
});

test('pypiLatest returns empty when the request fails', async () => {
  assert.equal(await pypiLatest('lizard', fakeFetch({}, { okStatus: false })), '');
});

test('githubLatest reads tag_name without the leading v', async () => {
  // GitHub tags are "v8.18.2"; the comparison needs the bare number or every
  // binary tool reads as outdated on every run.
  assert.equal(await githubLatest('gitleaks/gitleaks', fakeFetch({ tag_name: 'v8.18.2' })), '8.18.2');
});

test('githubLatest tolerates a payload without tag_name', async () => {
  assert.equal(await githubLatest('a/b', fakeFetch({})), '');
});

test('githubLatest returns empty when the request fails', async () => {
  assert.equal(await githubLatest('a/b', fakeFetch({}, { okStatus: false })), '');
});

// ── pipProbe ─────────────────────────────────────────────────────────────────

/** A fresh, unprobed pip row. Each test owns its own so order cannot leak. */
function pipRow(name = 'lizard') {
  return { name, kind: 'pip', pkg: name, path: '', present: false, version: '', latest: '' };
}

/**
 * A `pipToolRuntime` answer: the shebang interpreter and the metadata it reads.
 *
 * This is what pipProbe consults now. It used to ask `pipShowVersion(pkg,
 * pythonBin)`, which reported the version of whichever `python` came first on
 * PATH -- measured 2026-12-09 that meant lizard 1.26.1 / semgrep 1.188.0 while
 * the gate executed 1.25.1 / 1.183.0 from a different interpreter.
 */
function runtime(path = '/usr/bin/lizard', version = '1.17.10', interpreter = '/usr/bin/python3') {
  return () => ({ path, interpreter, version });
}

/**
 * Run pipProbe with metadata answering `shown` and the PATH probe at `path`.
 * The metadata branch decides version/path precedence, so every case here
 * controls the two sources independently.
 */
function probeWithPip(row, { shown = '1.17.10', path = '/usr/bin/lizard', version = '1.17.10' } = {}) {
  pipProbe({ name: row.name, pkg: row.pkg }, row, {
    pipToolRuntime: runtime(path, shown),
    toolVersion: () => ({ path, version }),
  });
  return row;
}

test('pipProbe records pip metadata when pip show answers', () => {
  const row = probeWithPip(pipRow());
  assert.equal(row.present, true);
  assert.equal(row.version, '1.17.10');
  assert.equal(row.path, '/usr/bin/lizard');
});

test('pipProbe synthesises a path when pip knows the package but PATH does not', () => {
  // Installed in a venv that is not on PATH: still present, and the path has to
  // say how to reach it rather than being empty.
  const row = pipRow();
  pipProbe({ name: 'lizard', pkg: 'lizard' }, row, {
    pipToolRuntime: runtime('', '1.17.10'),
    toolVersion: () => ({ path: '', version: '' }),
  });
  assert.equal(row.present, true);
  assert.equal(row.path, 'python -m pip show lizard');
});

test('pipProbe falls back to the PATH probe when pip metadata is empty', () => {
  const row = pipRow();
  pipProbe({ name: 'lizard', pkg: 'lizard' }, row, {
    pipToolRuntime: runtime('/usr/local/bin/lizard', ''),
    toolVersion: () => ({ path: '/usr/local/bin/lizard', version: '1.17.10' }),
  });
  assert.equal(row.present, true);
  assert.equal(row.version, '1.17.10');
  assert.equal(row.path, '/usr/local/bin/lizard');
});

test('pipProbe leaves the row absent when neither source answers', () => {
  const row = pipRow();
  pipProbe({ name: 'lizard', pkg: 'lizard' }, row, {
    pipToolRuntime: runtime('', ''),
    toolVersion: () => ({ path: '', version: '' }),
  });
  assert.equal(row.present, false);
  assert.equal(row.path, '');
});

// ── detect ───────────────────────────────────────────────────────────────────

test('detect defaults a non-pip row to absent when the probe finds nothing', () => {
  const row = detect({ name: 'jscpd', kind: 'npm', pkg: 'jscpd' }, { toolVersion: () => ({ path: '', version: '' }) });
  assert.equal(row.present, false);
  assert.equal(row.status, 'ok', 'status is left for classify to decide');
});

test('detect marks a non-pip row present from the PATH probe', () => {
  const row = detect({ name: 'jscpd', kind: 'npm', pkg: 'jscpd' }, {
    toolVersion: () => ({ path: '/usr/bin/jscpd', version: 'jscpd 5.4.3' }),
  });
  assert.equal(row.present, true);
  assert.equal(row.path, '/usr/bin/jscpd');
  assert.equal(row.version, '5.4.3');
});

test('detect routes pip specs through pipProbe', () => {
  const row = detect({ name: 'lizard', kind: 'pip', pkg: 'lizard' }, {
    pipProbe: (spec, r) => { r.present = true; r.version = '9.9.9'; r.path = '/x'; },
  });
  assert.equal(row.present, true);
  assert.equal(row.version, '9.9.9');
});

// ── latestFor ────────────────────────────────────────────────────────────────

test('latestFor routes npm rows to the npm source only', async () => {
  const hit = [];
  const v = await latestFor({ kind: 'npm', pkg: 'jscpd' }, {
    npmLatest: () => { hit.push('npm'); return '5.4.3'; },
    pipLatest: async () => { hit.push('pip'); return '9.9.9'; },
    githubLatest: async () => { hit.push('gh'); return '9.9.9'; },
  });
  assert.equal(v, '5.4.3');
  assert.deepEqual(hit, ['npm']);
});

test('latestFor routes pip rows to the pip source only', async () => {
  const hit = [];
  const v = await latestFor({ kind: 'pip', pkg: 'lizard' }, {
    npmLatest: () => { hit.push('npm'); return '1.0.0'; },
    pipLatest: async () => { hit.push('pip'); return '1.17.10'; },
    githubLatest: async () => { hit.push('gh'); return '1.0.0'; },
  });
  assert.equal(v, '1.17.10');
  assert.deepEqual(hit, ['pip']);
});

test('latestFor routes binary rows to the github source only', async () => {
  const hit = [];
  const v = await latestFor({ kind: 'binary', repo: 'a/b' }, {
    npmLatest: () => { hit.push('npm'); return '1.0.0'; },
    pipLatest: async () => { hit.push('pip'); return '1.0.0'; },
    githubLatest: async () => { hit.push('gh'); return '8.18.2'; },
  });
  assert.equal(v, '8.18.2');
  assert.deepEqual(hit, ['gh']);
});

test('latestFor answers empty for a kind with no release channel', async () => {
  // 'node' has no peer version; returning '' is what lets classify treat npx as
  // ok rather than permanently unverified.
  assert.equal(await latestFor({ kind: 'node' }, {}), '');
});

test('latestFor normalises the npm answer through semverOf', async () => {
  const v = await latestFor({ kind: 'npm', pkg: 'x' }, { npmLatest: () => '  v5.4.3\n' });
  assert.equal(v, '5.4.3');
});

// ---------------------------------------------------------------------------
// Issue #7: the version must come from the interpreter the GATE runs.
//
// MEASURED 2026-12-09 on this machine:
//
//   lizard   shebang /usr/bin/python3 (3.10) -> runs 1.25.1 | `python` (3.14) says 1.26.1
//   semgrep  shebang /usr/bin/python3 (3.10) -> runs 1.183.0 | `python` (3.14) says 1.188.0
//   checkov  shebang ~/.npm-global/bin/python (3.14) -> both agree
//
// So the report described a build the gate never executed, and `upgradeTool`
// (which used `pythonBin()`) upgraded the interpreter the gate does not use.
// ---------------------------------------------------------------------------

import { shebangBin, metadataVersion, pipToolRuntime } from '../scripts/lib/interpreter.mjs';

/** A fake script file whose first line is `shebang`. */
function scriptWithShebang(t, shebang) {
  const file = path.join(tmpDir(t), 'tool');
  fs.writeFileSync(file, `${shebang}\nprint("body")\n`);
  return file;
}

test('shebangBin reads the interpreter a console script will actually run under', (t) => {
  assert.equal(shebangBin(scriptWithShebang(t, '#!/usr/bin/python3')), '/usr/bin/python3');
  assert.equal(shebangBin(scriptWithShebang(t, '#!/home/u/.npm-global/bin/python -X utf8')), '/home/u/.npm-global/bin/python');
});

test('shebangBin resolves `env python3` through PATH, not by guessing', (t) => {
  const file = scriptWithShebang(t, '#!/usr/bin/env python3');
  const looked = [];
  const got = shebangBin(file, { whichImpl: (name) => { looked.push(name); return `/opt/bin/${name}`; } });
  assert.equal(got, '/opt/bin/python3');
  assert.deepEqual(looked, ['python3'], 'env takes the first non-flag argument as the program');
});

test('shebangBin returns empty for a file with no shebang, so the caller can fall back', (t) => {
  const file = path.join(tmpDir(t), 'binary');
  fs.writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]));
  assert.equal(shebangBin(file), '');
  assert.equal(shebangBin(path.join(tmpDir(t), 'missing')), '');
});

test('metadataVersion asks the given interpreter, not some other python', () => {
  const calls = [];
  const version = metadataVersion('lizard', '/usr/bin/python3', (cmd, args) => {
    calls.push({ cmd, args });
    return ok('1.25.1\n');
  });
  assert.equal(version, '1.25.1');
  assert.equal(calls[0].cmd, '/usr/bin/python3');
  assert.match(calls[0].args.join(' '), /importlib\.metadata/);
});

test('metadataVersion returns empty instead of throwing when the interpreter fails', () => {
  assert.equal(metadataVersion('lizard', '/usr/bin/python3', () => fail(1)), '');
  assert.equal(metadataVersion('lizard', '', () => ok('1.0.0')), '', 'no interpreter means no answer');
});

test('pipToolRuntime pairs the shebang interpreter with ITS metadata', () => {
  const runtime = pipToolRuntime('lizard', {
    which: () => '/home/u/.local/bin/lizard',
    shebangBin: () => '/usr/bin/python3',
    pythonBin: () => '/some/other/python',
    metadataVersion: (pkg, interp) => (interp === '/usr/bin/python3' ? '1.25.1' : '9.9.9'),
  });
  assert.deepEqual(runtime, {
    path: '/home/u/.local/bin/lizard',
    interpreter: '/usr/bin/python3',
    version: '1.25.1',
  });
});

test('pipToolRuntime falls back to pythonBin only when there is no shebang', () => {
  const runtime = pipToolRuntime('lizard', {
    which: () => '/home/u/.local/bin/lizard',
    shebangBin: () => '',
    pythonBin: () => '/fallback/python',
    metadataVersion: () => '1.25.1',
  });
  assert.equal(runtime.interpreter, '/fallback/python');
});

test('a banner/metadata split is reported, not silently resolved', () => {
  // Two interpreters installed two versions. The metadata (from the shebang
  // interpreter) is what the gate runs, so it wins the version column -- but a
  // reader has to be able to see that the PATH banner disagreed.
  const row = { name: 'lizard', kind: 'pip', pkg: 'lizard', path: '', present: false, version: '', latest: '' };
  pipProbe({ name: 'lizard', pkg: 'lizard' }, row, {
    pipToolRuntime: () => ({ path: '/usr/bin/lizard', interpreter: '/usr/bin/python3', version: '1.25.1' }),
    toolVersion: () => ({ path: '/usr/bin/lizard', version: 'lizard 1.26.1' }),
  });
  assert.equal(row.version, '1.25.1', 'the gate runs the shebang interpreter, so that version decides');
  assert.equal(row.banner, '1.26.1');
  assert.match(row.versionConflict, /1\.25\.1/);
  assert.match(row.versionConflict, /1\.26\.1/);
});

test('agreeing or single-source versions report no conflict', () => {
  const agreeing = { name: 'lizard', kind: 'pip', pkg: 'lizard', path: '', present: false, version: '', latest: '' };
  pipProbe({ name: 'lizard', pkg: 'lizard' }, agreeing, {
    pipToolRuntime: () => ({ path: '/usr/bin/lizard', interpreter: '/usr/bin/python3', version: '1.25.1' }),
    toolVersion: () => ({ path: '/usr/bin/lizard', version: 'lizard 1.25.1' }),
  });
  assert.equal(agreeing.versionConflict, '');

  const metadataOnly = { name: 'lizard', kind: 'pip', pkg: 'lizard', path: '', present: false, version: '', latest: '' };
  pipProbe({ name: 'lizard', pkg: 'lizard' }, metadataOnly, {
    pipToolRuntime: () => ({ path: '/usr/bin/lizard', interpreter: '/usr/bin/python3', version: '1.25.1' }),
    toolVersion: () => ({ path: '/usr/bin/lizard', version: '' }),
  });
  assert.equal(metadataOnly.versionConflict, '', 'one unanswered source is not a disagreement');
});
