import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './platform.mjs';
import { tryMkdir, tryReadFile, tryWriteFile } from './safe-io.mjs';

/**
 * A run-scoped cache for version lookups (issue #12).
 *
 * THE PROBLEM, MEASURED
 * ---------------------
 * One reinstall/audit round asks the same idempotent question over and over.
 * Measured 2026-12-09: `npm view @boyingliu01/xp-gate version` took 68.8 s, and
 * `latestFor` across the eight gate tools totalled 107 s for answers that
 * cannot change between the calls.
 *
 * A run is not one process, though. `reinstall --apply` shells out to `verify`,
 * `audit` shells out to `verify --quick`, and a round is a sequence of scripts.
 * An in-memory cache would therefore answer the second question inside one
 * process and miss it in the next -- which is the exact shape of the waste.
 *
 * WHY THIS DOES NOT REINTRODUCE THE npm-CACHE BUG
 * ----------------------------------------------
 * `probes.mjs` documents why the npm HTTP cache MUST be bypassed: after 0.39.0
 * a stale entry kept answering 0.38.126, and both "already latest" and "update
 * available" are wrong when the answer is stale. That bug's defining feature
 * was an unbounded lifetime; a cache with no end is indistinguishable from a
 * wrong constant.
 *
 * So this one is bounded three ways:
 *
 *   - one directory per RUN (`reinstall-runs/<stamp>/latest-cache.json`), or a
 *     per-process temp file when there is no run -- never a global store;
 *   - a TTL in MINUTES (5), not hours;
 *   - `--no-cache` disables it, for the case the TTL exists for: a release
 *     published seconds ago that the CDN has not propagated.
 *
 * FAILURES ARE NOT CACHED: a timeout is not an answer, and caching `''` would
 * let one lost packet decide the rest of the round.
 *
 * CACHE HITS ARE OBSERVABLE: a lookup that returns in 0 ms must not read as
 * "the registry says so", so callers get `cached: true` and the JSON output
 * carries it.
 */

/** Five minutes: covers one round, short enough not to lie about a release. */
export const LATEST_CACHE_TTL_MS = 5 * 60 * 1000;

/** Env var that points the cache at a run directory (set by reinstall/audit). */
const CACHE_DIR_ENV = 'XP_SKILL_RUN_DIR';

/**
 * Process-wide switch. Tests start with the cache OFF so a faked lookup cannot
 * be answered from a previous test's answer; the CLI enables it explicitly.
 *
 * This default is not a formality. It is the same rule the npm cache taught us
 * (see above): a cache nobody chose is a cache nobody can reason about, and
 * here it would make a test pass because an earlier test asked the same key.
 */
let disabled = true;

/** Everything read or written this process, so a second call is free. */
const inMemory = new Map();

/**
 * Turn the cache off for the rest of the process.
 *
 * A function rather than a mutable export so the reason stays next to the code
 * that honours it: `--no-cache` is for "a release was just published and I need
 * to see it now", which no TTL can serve.
 */
export function disableLatestCache() {
  disabled = true;
  inMemory.clear();
}

/** Turn the cache on for the rest of the process (the CLI does this once). */
export function enableLatestCache() {
  disabled = false;
  inMemory.clear();
}

/** Whether the cache is currently active; the CLI reports this in `--json`. */
export function isLatestCacheEnabled() {
  return !disabled;
}

/** The file this run uses, or '' when there is no writable run directory. */
function cacheFile() {
  const dir = process.env[CACHE_DIR_ENV];
  if (dir && fs.existsSync(dir)) return path.join(dir, 'latest-cache.json');
  // No run directory: fall back to a per-process temp file rather than a
  // shared one, so two concurrent scripts cannot read each other's answers.
  return path.join(HOME, '.dsh', '.latest-cache', `${process.pid}.json`);
}

function readFile(file) {
  // An unreadable cache is a cache miss, never an error: the caller's next step
  // is to ask the registry, which is what a miss already means.
  const read = tryReadFile(file);
  if (!read.ok) return {};
  try {
    return JSON.parse(read.text) || {};
  } catch {
    // A truncated or corrupted file is also a miss; it will be rewritten.
    return {};
  }
}

function writeFile(file, entries) {
  // A cache that cannot be written is a cache that misses; never an error.
  tryMkdir(path.dirname(file));
  tryWriteFile(file, `${JSON.stringify(entries)}\n`);
}

/**
 * Run `produce` unless this key answered recently.
 *
 * Returns `{ version, cached }` where `cached` says whether the underlying
 * lookup actually ran. Only a non-empty answer is stored: a failed lookup must
 * be retried, not remembered.
 *
 * `now` is injectable so the TTL can be tested without waiting five minutes.
 */
export function remember(key, produce, now = Date.now()) {
  if (disabled) return { version: produce(), cached: false };

  try {
    return rememberInFile(key, produce, now);
  } catch (error) {
    // A cache layer must never be the reason a lookup fails: fall back to
    // asking, and let the caller see an ordinary (uncached) answer.
    return { version: produce(), cached: false, cacheError: error.message };
  }
}

/** The cached path, separated so `remember` owns one guard around all of it. */
function rememberInFile(key, produce, now) {
  const file = cacheFile();
  try {
    const hit = freshEntry(readFile(file)[key] || inMemory.get(key), now);
    if (hit) return { version: hit.version, cached: true };
  } catch {
    // A cache that cannot be READ is a miss; `store` below rewrites it.
    inMemory.delete(key);
  }
  return store(file, key, produce(), now);
}

/** The entry when it is still inside the TTL, else null. */
function freshEntry(entry, now) {
  if (!entry || !entry.at) return null;
  return now - entry.at < LATEST_CACHE_TTL_MS ? entry : null;
}

/**
 * Persist a non-empty answer and report it as freshly fetched.
 *
 * A failed lookup is not stored: caching `''` would let one lost packet decide
 * the rest of the round, and the retry policy exists so a second attempt can
 * still succeed.
 */
function store(file, key, version, now) {
  if (!version) return { version: '', cached: false };
  const fresh = { version, at: now };
  inMemory.set(key, fresh);
  try {
    writeFile(file, { ...readFile(file), [key]: fresh });
  } catch {
    // Still in memory for the rest of this process; the disk copy is an
    // optimisation for the next script, not a correctness requirement.
  }
  return { version, cached: false };
}

/** Forget everything (tests; and a caller that knows it must re-ask). */
export function clearLatestCache() {
  inMemory.clear();
  const file = cacheFile();
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Nothing to remove is the desired end state anyway.
  }
}
