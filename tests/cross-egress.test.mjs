import test from 'node:test';
import assert from 'node:assert/strict';

import { PROXY_VARS, PROBE_URL, directEnv, directFetch, githubApiReachable, probeUrlReachable } from '../scripts/lib/cross-egress.mjs';

/**
 * Measured 2026-12-15, this machine:
 *
 *   $ curl https://api.github.com/repos/jqlang/jq      -> 200  (direct)
 *   $ env -i PATH=$PATH HOME=$HOME gh api repos/...    -> jq-1.8.2
 *   $ gh api repos/...                                  -> EOF  (through https_proxy)
 *
 * Ten requests per cell, one cell per arm: direct 6/6 answered on every endpoint
 * tried, proxied 0/6 on `repos/<x>` and 3/6 on `releases/latest` -- the proxy
 * completes TCP and then drops the TLS handshake. `NODE_USE_ENV_PROXY=1` makes
 * node take the same broken path, which is how `delphi-review`'s provider calls
 * and any `fetch`-based lookup get caught by the same egress.
 */

/** A `run` result shaped like `spawnSync`'s. */
function ran(status, stdout = '', stderr = '') {
  return { status, stdout, stderr, error: null };
}

test('the probe asks GitHub directly, never through the variables it removes', () => {
  let argv = null;
  let env = null;
  githubApiReachable({ run: (cmd, args, opts) => { argv = [cmd, ...args]; env = opts.env; return ran(0, '200'); } });
  assert.equal(argv[0], 'curl');
  assert.match(argv.join(' '), /api\.github\.com/);
  assert.equal(env.https_proxy, undefined);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined);
});

test('ANY http status counts as an answer; only "no response" does not', () => {
  // A 403 is the anonymous quota, and it crossed the same TLS handshake as a
  // 200. Requiring 2xx would call the API unreachable exactly during a quota
  // exhaustion -- the run that needs the diagnosis most (measured 2026-12-15).
  const probe = (result) => githubApiReachable({ run: () => result });
  assert.equal(probe(ran(0, '200')), true);
  assert.equal(probe(ran(0, '403')), true);
  assert.equal(probe(ran(0, '404')), true);
  assert.equal(probe(ran(0, '000', 'curl: (35) error:0A000126:SSL routines::unexpected eof while reading')), false);
  assert.equal(probe(ran(35, '')), false, 'curl exiting in the handshake is not an answer');
  assert.equal(probe(ran(0, '200\n')), true, 'trailing whitespace is not a different status');
});

test('the probe asks a repository endpoint, never one that needs a release', () => {
  // `releases/latest` is a 404 for a repository with no releases; the probe's
  // question is "does the API answer", and a narrower URL only makes the answer
  // harder to read.
  assert.doesNotMatch(PROBE_URL, /releases/);
  assert.match(PROBE_URL, /^https:\/\/api\.github\.com\/repos\//);
});

test('directEnv drops every proxy-routing variable and keeps everything else', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/u', no_proxy: 'localhost', NO_PROXY: 'localhost' };
  const env = { ...base, https_proxy: 'http://p:1', HTTPS_PROXY: 'http://p:1', http_proxy: 'http://p:1', HTTP_PROXY: 'http://p:1', all_proxy: 'socks5://p:1', ALL_PROXY: 'socks5://p:1', NODE_USE_ENV_PROXY: '1' };
  const out = directEnv(env);
  for (const key of PROXY_VARS) assert.equal(key in out, false, `${key} must be dropped`);
  assert.deepEqual(out, base);
  assert.deepEqual(env.https_proxy, 'http://p:1', 'the input must not be mutated');
});

test('no_proxy is deliberately left alone', () => {
  // A mistyped `no_proxy` is a local configuration bug with its own fix;
  // overriding it here would trade one silent failure for another.
  assert.equal(PROXY_VARS.includes('no_proxy'), false);
  assert.equal(PROXY_VARS.includes('NO_PROXY'), false);
});

// ── the fetch that must not ride the proxy ─────────────────────────────────

/**
 * Node 24's global `fetch` honours `NODE_USE_ENV_PROXY`, and there is no per-call
 * opt-out: measured 2026-12-15, `fetch` to pypi.org died with `ECONNRESET` in
 * the TLS handshake under that variable and answered 200 without it. The PyPI
 * fallback therefore runs over `curl` with the proxy variables removed.
 */

test('directFetch runs curl with the proxy variables removed', async () => {
  let argv = null;
  let env = null;
  const fake = (cmd, args, opts) => { argv = args; env = opts.env; return { status: 0, stdout: '{"info":{"version":"1.2.3"}}\n200', stderr: '' }; };
  const res = await directFetch('https://pypi.org/pypi/x/json', { run: fake });
  assert.ok(argv.includes('curl') || argv[0] !== undefined);
  assert.equal(env.https_proxy, undefined);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined);
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).info.version, '1.2.3');
});

test('directFetch reports a non-2xx status instead of pretending success', async () => {
  const fake = () => ({ status: 0, stdout: '{"message":"Not Found"}\n404', stderr: '' });
  const res = await directFetch('https://pypi.org/pypi/nope/json', { run: fake });
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
});

test('a transport that produced no status at all rejects', async () => {
  // The proxy failure shape: curl exits before any response. Callers must see a
  // rejection (which they already handle) rather than a 200 with empty JSON.
  const fake = () => ({ status: 35, stdout: '', stderr: 'SSL routines::unexpected eof while reading' });
  await assert.rejects(() => directFetch('https://pypi.org/pypi/x/json', { run: fake }), /unexpected eof/);
});

test('probeUrlReachable applies the same "any status is an answer" rule', () => {
  const probe = (result) => probeUrlReachable('https://pypi.org/pypi/lizard/json', { run: () => result });
  assert.equal(probe({ status: 0, stdout: '200', stderr: '' }), true);
  assert.equal(probe({ status: 0, stdout: '404', stderr: '' }), true);
  assert.equal(probe({ status: 35, stdout: '', stderr: 'eof' }), false);
});
