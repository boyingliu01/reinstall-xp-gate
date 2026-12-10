import { semverOf } from './version.mjs';
import { remember } from './latest-cache.mjs';

/**
 * Package-registry lookups: PyPI, and the small HTTP helper they share.
 *
 * Split from `probes.mjs`, which had reached 15 exports against Gate 4's
 * ceiling of 10. The seam is transport, not topic: these functions speak HTTP
 * to a registry and cache the answer, while what stayed behind speaks to a
 * package MANAGER on disk (`npm view`, `pip index versions`).
 */

export async function fetchJsonVersion(url, timeoutMs, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, {
      headers: { 'user-agent': 'reinstall-xp-gate' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function pypiLatest(pkg, fetchImpl = fetch) {
  const key = `pypi:${pkg}`;
  const hit = remember(key, () => '');
  if (hit.cached) return hit.version;
  const version = await fetchPypiVersion(pkg, fetchImpl);
  if (version) remember(key, () => version);
  return version;
}

/** The PyPI JSON `info.version`, normalised, or '' when the request failed. */
async function fetchPypiVersion(pkg, fetchImpl) {
  const payload = await fetchJsonVersion(`https://pypi.org/pypi/${pkg}/json`, 8000, fetchImpl);
  return payload ? semverOf(payload.info?.version || '') : '';
}

