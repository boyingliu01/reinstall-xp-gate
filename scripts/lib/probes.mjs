import fs from 'node:fs';
import path from 'node:path';
import { runNpm, which, run } from './proc.mjs';
import { semverOf } from './version.mjs';
import { remember } from './latest-cache.mjs';
import { directEnv, directFetch } from './cross-egress.mjs';
import { fetchJsonVersion, pypiLatest } from './registries.mjs';

export { fetchJsonVersion, pypiLatest } from './registries.mjs';
export {
  NPM_LOOKUP_TOTAL_BUDGET_MS,
  NPM_LOOKUP_TIMEOUT_MS,
  OFFICIAL_REGISTRY,
  classifyNpmFailure,
  npmLatest,
  npmLatestDetail,
  npmLatestOfficial,
  npmLatestOfficialDetail,
} from './npm-probe.mjs';
import { npmLatest } from './npm-probe.mjs';
import { tryReadFile } from './safe-io.mjs';

import { pythonBin } from './interpreter.mjs';
import { githubRelease } from './github.mjs';

/**
 * Asking each package manager what version is installed, and what is newest.
 *
 * Split out of `tools.mjs` (Gate 4: 18 exports, maximum 10). Everything here
 * shells out to one ecosystem's CLI or fetches one registry's JSON; how those
 * answers are COMBINED into a report row is a different job and stays in
 * `tools.mjs`.
 *
 * The `deps` injection that used to be shared is still shared: each exported
 * function takes the lookups it needs, so a test can fake one ecosystem without
 * touching the others.
 */

/**
 * Budget for installing a global package, shared by the npm and pip paths.
 *
 * These two carried the same bare 600000: one intent copied twice, so fixing a
 * slow install on one side left the other behind. Unlike the lookup timeouts in
 * proc.mjs (which are separate decisions that happen to share a number), this
 * really is one budget for one kind of operation.
 */
export const PACKAGE_INSTALL_TIMEOUT_MS = 600000;

export function pipShowVersion(pkg, findPython = pythonBin, spawn = run) {
  const py = findPython();
  if (!py) return '';
  try {
    return versionField(spawn(py, ['-m', 'pip', 'show', pkg], { timeout: 30000 }));
  } catch {
    // An interpreter that cannot even be started has no metadata to offer; the
    // caller falls back to the banner, which is the documented order.
    return '';
  }
}

/** The `Version:` value of a `pip show` result, or '' when it did not answer. */
function versionField(result) {
  if (result.status !== 0) return '';
  const m = String(result.stdout || '').match(/^Version:\s*(\S+)/m);
  return m ? m[1] : '';
}












/** The `pkg (1.2.3)` value of a `pip index versions` result, or null. */
function indexVersionField(result) {
  if (result.status !== 0) return null;
  const m = String(result.stdout || '').match(/^[^\s()]+\s+\(([^)]+)\)/m);
  return m ? semverOf(m[1]) : null;
}

/**
 * checkov 的 PyPI JSON 体积达数十 MB，8s 内拉不完；`pip index versions` 只回
 * 一个短响应，先走它，失败再退回 PyPI JSON。
 */
export async function pipLatest(pkg, deps = {}) {
  const d = { ...PIP_LATEST_DEPS, ...deps };
  const hit = remember(`pip:${pkg}`, () => '');
  if (hit.cached) return hit.version;

  const found = indexLookup(pkg, d);
  if (found) {
    remember(`pip:${pkg}`, () => found);
    return found;
  }
  // Fall back to PyPI JSON; that answer is cached by `pypiLatest` itself, and
  // the transport is corrected because `fetch` cannot opt out per call.
  return d.pypiLatest(pkg, directTransport(d));
}

/**
 * `pip index versions` for one package, or null when it cannot answer.
 *
 * DIRECT, for the reason `cross-egress.mjs` measured: `pip` inherits the egress
 * proxy from this process, and that proxy dies in the TLS handshake here -- so
 * the lookup answered nothing and read as "cannot determine the latest version"
 * (measured 2026-12-15: lizard and checkov, every run).
 *
 * Split out of `pipLatest` to keep that function under this project's CCN
 * ceiling of 5; the two probes it wraps are one decision.
 */
function indexLookup(pkg, d) {
  const py = d.pythonBin();
  if (!py) return null;
  const args = ['-m', 'pip', 'index', 'versions', pkg];
  return indexVersionField(d.run(py, args, { timeout: 45000, env: directEnv() }));
}

/**
 * The PyPI fallback's transport: `fetch`-shaped, but on curl without the proxy.
 *
 * `pypiLatest(pkg, fetchImpl)` takes the transport as its second parameter, so
 * this is where the correction lives rather than inside `registries.mjs`.
 */
function directTransport(d) {
  if (d.fetchImpl) return d.fetchImpl;
  return (url, init) => directFetch(url, { timeout: init?.signal?.timeout ?? 8000, run: d.run });
}

/**
 * The lookups `pipLatest` can reach, as data.
 *
 * Written as a table because spelling them as `deps.x || realX` cost three
 * branches each and pushed this function to CCN 7, over the project's ceiling of
 * 5. Adding a seam now costs a row instead of a branch.
 */
const PIP_LATEST_DEPS = { pythonBin, run, pypiLatest };




/**
 * The newest release tag for `repo`, or '' when it could not be read.
 *
 * Delegates to `lib/github.mjs`, which tries the authenticated channel first
 * (issue #8): anonymous REST is capped at 60 requests/hour/IP and was measured
 * already exhausted, which is why every binary tool reported `unverified`.
 */
export async function githubLatest(repo, deps = {}) {
  return (await githubLatestDetail(repo, deps)).version;
}

/**
 * Accept either a deps bag or a bare `fetchImpl`.
 *
 * `githubLatest(repo, fetchImpl)` is the signature every existing call site and
 * test uses, and this module took exactly that before issue #8 added channels.
 * A function in the second position is a transport; reading it as a deps object
 * would make every channel look absent and silently answer ''.
 */
function asGithubDeps(deps) {
  return typeof deps === 'function' ? { fetchImpl: deps } : deps;
}

/**
 * `githubLatest` with WHY it failed, so the report can distinguish "quota
 * exhausted, reset at 18:12" from "network unreachable".
 *
 * The reason is not cached: `remember` stores only a non-empty version, so a
 * failed lookup is retried next round rather than remembered as final.
 */
export async function githubLatestDetail(repo, deps = {}) {
  const key = `github:${repo}`;
  const d = asGithubDeps(deps);
  const hit = remember(key, () => '');
  if (hit.cached) return { version: hit.version, reason: '', cached: true };
  const outcome = await githubRelease(repo, d);
  if (outcome.version) remember(key, () => outcome.version);
  // `raw` (the release tag as published) is carried, not stored: it is derived
  // from the version, and a cache hit can rebuild it. Dropping it here is what
  // made every binary download build a URL without the `v` (2026-12-11).
  return { version: outcome.version, reason: outcome.reason, channel: outcome.channel, raw: outcome.raw || '', cached: false };
}
