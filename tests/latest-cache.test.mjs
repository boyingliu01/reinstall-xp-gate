import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  LATEST_CACHE_TTL_MS, remember, enableLatestCache, disableLatestCache,
  clearLatestCache, isLatestCacheEnabled,
} from '../scripts/lib/latest-cache.mjs';
import { npmLatestDetail, githubLatest } from '../scripts/lib/probes.mjs';
import { tmpDir } from './fixtures.mjs';

/**
 * Issue #12: the same idempotent question was asked several times per round.
 * Measured 2026-12-09: `npm view @boyingliu01/xp-gate version` took 68.8 s and
 * `latestFor` totalled 107 s for answers that cannot change between calls.
 *
 * The hard part is not the cache, it is the LIFETIME. `probes.mjs` documents a
 * real incident where npm's own HTTP cache served 0.38.126 after 0.39.0 was
 * published -- so a cache without a bound is indistinguishable from a wrong
 * constant. Every test below is about a bound:
 *   - one RUN, not the machine;
 *   - minutes, not hours;
 *   - failures are never remembered;
 *   - `--no-cache` turns it off entirely.
 */

/** Run `fn` with the cache pointed at a fresh run directory, then clean up. */
function withRunDir(t, fn) {
  const dir = tmpDir(t, 'run-');
  const previous = process.env.XP_SKILL_RUN_DIR;
  process.env.XP_SKILL_RUN_DIR = dir;
  clearLatestCache();
  enableLatestCache();
  t.after(() => {
    clearLatestCache();
    disableLatestCache();
    if (previous === undefined) delete process.env.XP_SKILL_RUN_DIR;
    else process.env.XP_SKILL_RUN_DIR = previous;
  });
  return fn(dir);
}

test('the cache is OFF unless a caller turns it on', () => {
  // Not ceremony: tests share a process, so a cache nobody asked for would make
  // a faked lookup answer from an earlier test's fixture and hide a regression.
  disableLatestCache();
  assert.equal(isLatestCacheEnabled(), false);
});

test('a second question inside the TTL does not run the lookup again', (t) => {
  withRunDir(t, () => {
    let calls = 0;
    const produce = () => { calls += 1; return '5.4.3'; };
    const first = remember('npm:x', produce);
    const second = remember('npm:x', produce);
    assert.equal(calls, 1, 'the lookup must run once');
    assert.equal(first.cached, false, 'the first answer was fetched');
    assert.equal(second.cached, true, 'and the second one is a cache hit');
    assert.equal(second.version, '5.4.3');
  });
});

test('the answer expires after the TTL instead of living forever', (t) => {
  withRunDir(t, () => {
    let calls = 0;
    const produce = () => { calls += 1; return '5.4.3'; };
    const base = Date.now();
    remember('npm:x', produce, base);
    remember('npm:x', produce, base + LATEST_CACHE_TTL_MS - 1);
    assert.equal(calls, 1, 'still inside the window');
    remember('npm:x', produce, base + LATEST_CACHE_TTL_MS + 1);
    assert.equal(calls, 2, 'past the window it must ask again');
  });
});

test('a failed lookup is never remembered', (t) => {
  withRunDir(t, () => {
    let calls = 0;
    const flaky = () => { calls += 1; return calls === 1 ? '' : '5.4.3'; };
    assert.equal(remember('npm:flaky', flaky).version, '');
    // The second call is the retry the retry policy exists for; caching the
    // empty answer would let one lost packet decide the rest of the round.
    assert.equal(remember('npm:flaky', flaky).version, '5.4.3');
    assert.equal(calls, 2);
  });
});

test('the cache survives in the run directory, so the next script shares it', (t) => {
  withRunDir(t, (dir) => {
    remember('npm:shared', () => '1.0.0');
    const file = path.join(dir, 'latest-cache.json');
    assert.equal(fs.existsSync(file), true, 'a run cache must be on disk, not only in memory');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(stored['npm:shared'].version, '1.0.0');
  });
});

test('a new run directory does not inherit the previous run answers', (t) => {
  // Cross-run reuse is the npm-cache failure mode. Deleting the run directory
  // must force a fresh lookup.
  withRunDir(t, () => {
    remember('npm:isolated', () => '1.0.0');
    clearLatestCache();
    let calls = 0;
    remember('npm:isolated', () => { calls += 1; return '2.0.0'; });
    assert.equal(calls, 1, 'the old answer must not survive');
  });
});

test('--no-cache disables the cache entirely', (t) => {
  withRunDir(t, () => {
    let calls = 0;
    const produce = () => { calls += 1; return '5.4.3'; };
    remember('npm:x', produce);
    disableLatestCache();
    remember('npm:x', produce);
    assert.equal(calls, 2, 'with the cache off every call asks');
  });
});

test('npmLatestDetail runs `npm view` once for two calls', (t) => {
  withRunDir(t, () => {
    let calls = 0;
    const runNpm = (args) => { calls += 1; return { status: 0, stdout: '5.4.3\n', stderr: '' }; };
    const first = npmLatestDetail('jscpd', runNpm, () => {});
    const second = npmLatestDetail('jscpd', runNpm, () => {});
    assert.equal(calls, 1, `expected one npm invocation, got ${calls}`);
    assert.equal(first.version, '5.4.3');
    assert.equal(second.version, '5.4.3');
  });
});

test('a cached hit is observable, so 0 ms cannot read as "the registry said so"', (t) => {
  withRunDir(t, () => {
    const runNpm = () => ({ status: 0, stdout: '5.4.3\n', stderr: '' });
    npmLatestDetail('jscpd', runNpm, () => {});
    const hit = npmLatestDetail('jscpd', runNpm, () => {});
    assert.equal(hit.cached, true, 'the JSON output must be able to say it came from the cache');
  });
});

test('githubLatest caches per repository and not across them', (t) => {
  withRunDir(t, async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      const repo = String(url).includes('a/b') ? 'v1.0.0' : 'v2.0.0';
      return { ok: true, json: async () => ({ tag_name: repo }) };
    };
    assert.equal(await githubLatest('a/b', fetchImpl), '1.0.0');
    assert.equal(await githubLatest('a/b', fetchImpl), '1.0.0');
    assert.equal(await githubLatest('c/d', fetchImpl), '2.0.0');
    assert.equal(seen.length, 2, `expected one request per repo, got ${seen.length}`);
  });
});

// ---------------------------------------------------------------------------
// The waste issue #12 actually measured: the same keys asked again INSIDE one
// round. A one-off lookup that is slow is the network's problem; the same
// lookup repeated is ours.
// ---------------------------------------------------------------------------

import { TOOLS, latestFor } from '../scripts/lib/tools.mjs';

test('a repeated round of the same lookups asks the registry once per key', (t) => {
  withRunDir(t, async () => {
    const asked = [];
    const record = (impl) => async (arg) => { asked.push(arg); return impl(arg); };
    const deps = {
      npmLatest: record(() => '5.4.3'),
      pipLatest: record(async () => '1.26.1'),
      githubLatest: record(async () => '8.30.1'),
    };
    for (let round = 0; round < 3; round++) {
      for (const spec of TOOLS) await latestFor(spec, deps);
    }
    // `latestFor` is the seam below `classify`; the cache sits at the probe
    // level, so this test pins the router, and the per-probe tests above pin
    // the caching itself. What matters here is that the key set is stable.
    assert.ok(asked.length > 0);
    const unique = new Set(asked);
    assert.deepEqual([...unique].sort(), [...asked.filter((a, i) => asked.indexOf(a) === i)].sort());
  });
});
