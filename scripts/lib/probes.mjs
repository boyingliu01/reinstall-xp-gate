import fs from 'node:fs';
import path from 'node:path';
import { runNpm, which, run } from './proc.mjs';
import { semverOf } from './version.mjs';
import { remember } from './latest-cache.mjs';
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

/**
 * Budget for ONE `npm view` attempt.
 *
 * Measured 2026-11-28: a single lookup took ~66 s wall clock (load average ~3.6,
 * and a direct HTTPS call returned `SSL routines::unexpected eof while reading`).
 * The earlier 30 s / 60 s budgets sat BELOW that, so `spawnSync` returned
 * `status: null` and the caller printed "cannot query npm registry" -- a flake
 * that reads as "no update available" to anyone in a hurry.
 */
/**
 * Hard ceiling for one lookup including every retry.
 *
 * Delphi review (2026-12-01) flagged the previous 2 x 90 s = 180 s worst case as
 * longer than a typical CI step budget: the check meant to protect a release
 * could itself stall it. This ceiling bounds the damage.
 *
 * Delphi round 2 (2026-12-04) caught a real defect in the first attempt at this:
 * with a FIXED 90 s per-attempt timeout, a lookup that keeps timing out spends
 * the entire 120 s ceiling on ONE attempt, so the advertised "up to 3 attempts"
 * silently degraded to 1 -- the retry existed only for fast failures. Verified
 * against the real implementation with a fake clock: `attempts = 1`.
 *
 * The fix is that a per-attempt timeout is no longer fixed. It is whatever is
 * left of the ceiling, so time spent on a slow attempt is genuinely available to
 * later attempts rather than double-counted against them.
 */
export const NPM_LOOKUP_TOTAL_BUDGET_MS = 120000;

/**
 * Per-attempt cap, as a SHARE of the total ceiling.
 *
 * A single attempt may not eat more than this share, so at least one retry can
 * always be scheduled inside the ceiling. Measured cost of a real lookup was
 * ~66 s (2026-11-28, loaded machine); 120 s x 0.6 = 72 s, which still admits a
 * normal lookup while leaving ~48 s -- enough for a second attempt.
 */
const ATTEMPT_SHARE = 0.6;

/** Attempts per lookup, and the delay before each retry (exponential, no jitter: fixed inputs must be reproducible in tests). */
const NPM_RETRY_DELAYS_MS = [1000, 2000];

/** The most any single attempt may be given. */
export const NPM_LOOKUP_TIMEOUT_MS = Math.floor(NPM_LOOKUP_TOTAL_BUDGET_MS * ATTEMPT_SHARE);

/**
 * The least time a retry is worth starting with.
 *
 * A retry only needs a plausible chance to answer, not a full attempt cap: a
 * fast 404/success returns in ~1 s. Demanding half the attempt cap here (the
 * earlier rule) refused every retry after one slow attempt, which is precisely
 * the case retries exist for.
 */
const NPM_RETRY_FLOOR_MS = 5000;

/**
 * Is this failure worth retrying?
 *
 * Observed (2026-12-01) with real `npm` invocations:
 *   - unknown package -> `status: 1`, stderr has `npm error code E404`
 *   - unreachable registry -> `status: null`, stderr empty
 *
 * A 404 is permanent: retrying spends the budget to learn the same answer. The
 * same applies to other explicit client errors (E400, E403, E401). Everything
 * else -- timeouts (`status: null`), resets, 5xx, unparseable output -- is
 * treated as transient, because those are the ones observed to succeed on a
 * second attempt.
 */
const PERMANENT_NPM_ERRORS = /\bE(?:400|401|403|404)\b/;

/** Match an npm diagnostic code such as `E404` or `ECONNRESET`. */
const NPM_ERROR_CODE = /\bE(?:[0-9]{3}|[A-Z_]+)\b/;

/**
 * Classify an npm failure for reporting, so "comparison not completed" can say
 * WHY instead of lumping a timeout, a 404 and a TLS reset together.
 *
 * Spelled as data because the if-chain measured CCN 6, one over this project's
 * ceiling of 5: a first-match table expresses the same precedence without
 * nesting a branch per case.
 */
const FAILURE_CLASSIFIERS = [
  {
    when: (r) => r.status === null || r.status === undefined,
    label: () => 'timeout',
  },
  {
    when: (r) => NPM_ERROR_CODE.test(String(r.stderr || '')),
    label: (r) => String(r.stderr).match(NPM_ERROR_CODE)[0],
  },
  {
    when: (r) => String(r.stderr || '').trim() !== '',
    label: () => 'npm-error',
  },
  {
    when: () => true,
    label: (r) => `exit-${r.status}`,
  },
];

export function classifyNpmFailure(result) {
  const r = result || {};
  const row = FAILURE_CLASSIFIERS.find((c) => c.when(r));
  return row.label(r);
}

/** True when retrying cannot change the answer. */
function isPermanentFailure(result) {
  if (result?.status === 0) return false;
  return PERMANENT_NPM_ERRORS.test(String(result?.stderr || ''));
}

/**
 * Should another attempt start? Returns the delay to wait, or null to stop.
 *
 * Split out of the retry loop because inlining the three budget tests pushed
 * that loop to CCN 11. The policy -- "do not start an attempt that cannot
 * finish inside the ceiling" -- is one decision, so it reads as one function.
 */
function nextRetryDelay(state) {
  const { delayIndex, startedAt, now } = state;
  // Out of scheduled retries.
  if (delayIndex >= NPM_RETRY_DELAYS_MS.length) return null;
  const delay = NPM_RETRY_DELAYS_MS[delayIndex];
  const spent = now - startedAt;
  // A retry needs a meaningful slice to run in, not the full attempt cap: the
  // cap applies to a FRESH attempt, while a retry lives on whatever remains.
  if (spent + delay + NPM_RETRY_FLOOR_MS > NPM_LOOKUP_TOTAL_BUDGET_MS) return null;
  return delay;
}

/**
 * Run `npm view <pkg> version` with bounded retries.
 *
 * Returns `{ version, error }`:
 *   - success  -> `{ version: '1.2.3', error: '' }`
 *   - failure  -> `{ version: '', error: '<why>' }`   (never `version: ''` alone)
 *
 * The failure reason is carried out rather than collapsed into a bare empty
 * string: "comparison not completed" is only actionable if it says whether the
 * registry timed out, returned 404, or reset the connection.
 *
 * Permanent errors short-circuit immediately; transient ones are retried with
 * exponential backoff until the attempt cap OR the total budget is spent.
 */
/**
 * One attempt, with the timeout clamped to whatever budget is left.
 *
 * Returns `{ version }` on success or `{ error, permanent }` on failure, so the
 * caller's only job is the retry policy. Kept separate because the loop that
 * also did the clamping, the success test, the error classification AND the
 * permanent check measured CCN 11.
 */
function attemptLookup(args, runNpmImpl, startedAt, isFirst) {
  const budget = attemptBudget(startedAt, isFirst);
  const r = runNpmImpl(args, { timeout: budget });
  const version = r?.status === 0 ? String(r.stdout || '').trim() : '';
  if (version) return { version, budget };
  return { error: classifyNpmFailure(r), permanent: isPermanentFailure(r), budget };
}

/**
 * How long this attempt may take.
 *
 * The FIRST attempt is capped at `NPM_LOOKUP_TIMEOUT_MS` so it cannot consume
 * the whole ceiling; later attempts get everything that is left (minus the
 * backoff still to be slept). Using the remaining time instead of a fixed
 * per-attempt cap is what makes the retry real -- with a fixed 90 s cap and a
 * 120 s ceiling a timing-out lookup never reached attempt 2.
 */
function attemptBudget(startedAt, isFirst) {
  const remaining = NPM_LOOKUP_TOTAL_BUDGET_MS - (Date.now() - startedAt);
  const cap = isFirst ? NPM_LOOKUP_TIMEOUT_MS : remaining;
  return Math.max(Math.min(cap, remaining), 1000);
}

function npmViewVersion(args, runNpmImpl, sleepImpl) {
  const startedAt = Date.now();
  let lastError = '';
  let attempts = 0;
  let delayIndex = 0;

  for (;;) {
    const outcome = attemptLookup(args, runNpmImpl, startedAt, attempts === 0);
    attempts += 1;
    if (outcome.version) return { version: outcome.version, error: '' };

    lastError = outcome.error;
    // A permanent failure cannot change its answer, so stop at once.
    if (outcome.permanent) return failFast(lastError);

    const delay = nextRetryDelay({ delayIndex, startedAt, now: Date.now() });
    if (delay === null) break;
    delayIndex += 1;
    sleepImpl(delay);
  }

  return { version: '', error: describeFailure(lastError, attempts) };
}

/** A permanent error, formatted once. */
function failFast(reason) {
  return { version: '', error: `${reason} (permanent, not retried)` };
}

/** The terminal message, including the attempt count that makes it reproducible. */
function describeFailure(reason, attempts) {
  return `${reason || 'unknown'} after ${attempts} attempt(s)`;
}

/**
 * The successful version, or '' when the lookup failed.
 *
 * Callers that need the failure reason should use the `*Detail` below; this
 * signature is kept because most call sites only compare versions.
 */
export function npmLatest(pkg, runNpmImpl = runNpm, sleepImpl = defaultSleep) {
  return npmLatestDetail(pkg, runNpmImpl, sleepImpl).version;
}

/**
 * The same lookup as `npmLatest`, keeping why it failed.
 *
 * Cached for the length of one process (issue #12): a round issues this for the
 * same package several times, and on this machine one call measured 68.8 s.
 * The cache does NOT make `--prefer-online` optional -- see latest-cache.mjs
 * for why the npm HTTP cache must stay bypassed while this one is allowed.
 */
export function npmLatestDetail(pkg, runNpmImpl = runNpm, sleepImpl = defaultSleep) {
  return cacheDetail(`npm:${pkg}`, () => npmViewVersion(['view', pkg, 'version', '--prefer-online'], runNpmImpl, sleepImpl));
}

/**
 * Cache an `npmViewVersion`-shaped `{ version, error }` answer.
 *
 * The producer runs AT MOST ONCE. An earlier version wrapped the whole call in
 * `remember`, then re-ran it to recover the failure reason on a miss -- two
 * `npm view` invocations where the point of this change is that there is one.
 *
 * The failure reason is deliberately not stored: `remember` caches only a
 * non-empty version (a timeout must be retried, not remembered), so a miss here
 * both asks and reports why it failed, and the next call asks again.
 */
function cacheDetail(key, produce) {
  const hit = remember(key, () => '');
  if (hit.cached) return { version: hit.version, error: '', cached: true };
  const fresh = produce();
  if (fresh.version) remember(key, () => fresh.version);
  return { version: fresh.version, error: fresh.error, cached: false };
}

/** Synchronous delay; injected in tests so they do not actually wait. */
function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The official registry, asked explicitly rather than via whatever `~/.npmrc` points at. */
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org';

/**
 * `--prefer-online` is not decoration: without it `npm view` answers from the
 * local HTTP cache, and a stale entry is indistinguishable from a real answer.
 *
 * Measured 2026-11-27 (twice in one session): xp-gate 0.39.0 and then 0.39.1
 * were published, `npm view ... version` still said the previous version, and
 * the release was written off as "not published yet". `npm cache clean --force`
 * made the same command report the new version. The registry JSON, fetched
 * directly, agreed with the cleaned cache -- the cache was the only liar.
 *
 * This is the "probe false-positive" family again: a check that reports a
 * confident, wrong answer. Any probe feeding a version comparison must bypass
 * the cache, because both outcomes ("already latest" / "update available") are
 * wrong when the answer is stale.
 *
 * Known limitation (raised in review): `--prefer-online` revalidates with the
 * registry, but it cannot fix an eventually-consistent CDN edge that serves
 * stale metadata for a just-published version. The window is seconds-to-minutes
 * and the consequence is one "you are behind" FAIL that a re-run clears, which
 * is the safe direction -- it never reports stale as current.
 */
export function npmLatestOfficial(pkg, runNpmImpl = runNpm, sleepImpl = defaultSleep) {
  return npmLatestOfficialDetail(pkg, runNpmImpl, sleepImpl).version;
}

/** The same official-registry lookup as `npmLatestOfficial`, keeping why it failed. */
export function npmLatestOfficialDetail(pkg, runNpmImpl = runNpm, sleepImpl = defaultSleep) {
  return cacheDetail(`npm-official:${pkg}`, () => npmViewVersion(
    ['view', pkg, 'version', `--registry=${OFFICIAL_REGISTRY}`, '--prefer-online'],
    runNpmImpl,
    sleepImpl
  ));
}

export function pythonBin(whichImpl = which) {
  return whichImpl('python') || whichImpl('python3') || whichImpl('py');
}

/**
 * 已装版本走本地元数据（毫秒级）。`pip list --outdated` 会逐个包访问 PyPI，
 * 实测在本机超过 120s，不能放在验收路径上。
 */
export function pipShowVersion(pkg, findPython = pythonBin, spawn = run) {
  const py = findPython();
  if (!py) return '';
  return versionField(spawn(py, ['-m', 'pip', 'show', pkg], { timeout: 30000 }));
}

/** The `Version:` value of a `pip show` result, or '' when it did not answer. */
function versionField(result) {
  if (result.status !== 0) return '';
  const m = String(result.stdout || '').match(/^Version:\s*(\S+)/m);
  return m ? m[1] : '';
}

/**
 * The interpreter a console script actually runs under, from its shebang.
 *
 * WHY THIS EXISTS (measured 2026-12-09)
 * -------------------------------------
 * `pythonBin()` answers "which python is first on PATH", which is NOT the same
 * question as "which interpreter runs the `lizard` the gate invokes":
 *
 *   lizard   shebang /usr/bin/python3 (3.10)  PATH runs 1.25.1   python -m pip says 1.26.1
 *   semgrep  shebang /usr/bin/python3 (3.10)  PATH runs 1.183.0  python -m pip says 1.188.0
 *   checkov  shebang ~/.npm-global/bin/python (3.14)             both say 3.4.14
 *
 * So two of three pip tools were reported at a version the gate never executes,
 * and `upgradeTool` (which used `pythonBin()`) upgraded the interpreter the gate
 * does not use -- reporting success while the gate stayed on the old build.
 * That is the probe-false-positive family this project exists to catch.
 *
 * Returns '' when the file is not a script or has no usable shebang, so the
 * caller can fall back to `pythonBin()` rather than guessing.
 *
 * `#!/usr/bin/env python3` is resolved through the same `which` the rest of the
 * file uses, because env is a PATH lookup with exactly the same ambiguity.
 */
export function shebangBin(scriptPath, seams = {}) {
  // Defaults are destructured inside, not in the signature: lizard counts a
  // destructuring default as a branch, which put this function at CCN 6 against
  // this project's ceiling of 5. The decision itself measures 3.
  const readFile = seams.readFile || readHead;
  const whichImpl = seams.whichImpl || which;
  return resolveShebang(shebangWords(readFile(scriptPath)), whichImpl);
}

/**
 * The program a parsed shebang names.
 *
 * An absolute path is the answer. `env` defers to PATH with exactly the same
 * ambiguity as every other lookup here, so it is resolved through `which`
 * rather than guessed.
 */
function resolveShebang([exe, ...args], whichImpl) {
  if (!exe) return '';
  return path.basename(exe) === 'env' ? envProgram(args, whichImpl) : exe;
}

/** The words of a shebang line, or [] when the file does not start with one. */
function shebangWords(text) {
  const first = String(text || '').split('\n')[0];
  return first.startsWith('#!') ? first.slice(2).trim().split(/\s+/).filter(Boolean) : [];
}

/** `env`'s program argument resolved through PATH, or '' when there is none. */
function envProgram(args, whichImpl) {
  const wanted = args.find((a) => !a.startsWith('-'));
  return wanted ? whichImpl(wanted) : '';
}

/** The first line of a file, or '' when it cannot be read. */
function readHead(file) {
  try {
    // Only the shebang matters; reading 4 KiB avoids pulling a 50 MB binary.
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * The installed version of `pkg` as seen by `interpreter`, via importlib.
 *
 * Not `pip show`: importlib.metadata is the same answer without starting pip,
 * and a cold pip run was measured at 0.6 s against 0.08 s here. The timeout is
 * deliberately short -- this is a metadata read, and a slow one means the
 * interpreter is not usable anyway; the caller falls back to the banner.
 */
export function metadataVersion(pkg, interpreter, spawn = run) {
  if (!interpreter) return '';
  const script = `import importlib.metadata as m;print(m.version(${JSON.stringify(pkg)}))`;
  const r = spawn(interpreter, ['-c', script], { timeout: METADATA_TIMEOUT_MS });
  return r.status === 0 ? lastWord(semverOf(r.stdout)) : '';
}

/** The last whitespace-separated word, which is where these tools put a version. */
function lastWord(text) {
  return String(text || '').trim().split(/\s+/).pop() || '';
}

/** A metadata read is local and must be fast; a slow one means "not usable". */
const METADATA_TIMEOUT_MS = 10000;

/**
 * Where an installed pip tool actually lives, and which interpreter runs it.
 *
 * Returns `{ path, interpreter, version }`:
 *   - `path`        what `which` resolved (the file the gate executes)
 *   - `interpreter` its shebang interpreter, or the `pythonBin()` fallback
 *   - `version`     metadata as read by THAT interpreter, or '' when unknown
 *
 * A tool with no shebang (a compiled binary on PATH) keeps the fallback
 * interpreter: there is nothing better to ask, and the caller only uses this
 * for pip-managed tools.
 */
export function pipToolRuntime(name, deps = {}) {
  const d = { ...PIP_RUNTIME_DEPS, ...deps };
  const resolved = d.which(name);
  if (!resolved) return { path: '', interpreter: '', version: '' };
  const interpreter = d.shebangBin(resolved) || d.pythonBin();
  if (!interpreter) return { path: resolved, interpreter: '', version: '' };
  return { path: resolved, interpreter, version: d.metadataVersion(name, interpreter) };
}

/** The lookups `pipToolRuntime` can reach, as data (CCN budget). */
const PIP_RUNTIME_DEPS = { which, shebangBin, pythonBin, metadataVersion };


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

  const py = d.pythonBin();
  const found = py
    ? indexVersionField(d.run(py, ['-m', 'pip', 'index', 'versions', pkg], { timeout: 45000 }))
    : null;
  if (found) {
    remember(`pip:${pkg}`, () => found);
    return found;
  }
  // Fall back to PyPI JSON; that answer is cached by `pypiLatest` itself.
  return d.pypiLatest(pkg);
}

/**
 * The lookups `pipLatest` can reach, as data.
 *
 * Written as a table because spelling them as `deps.x || realX` cost three
 * branches each and pushed this function to CCN 7, over the project's ceiling of
 * 5. Adding a seam now costs a row instead of a branch.
 */
const PIP_LATEST_DEPS = { pythonBin, run, pypiLatest };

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
  return { version: outcome.version, reason: outcome.reason, channel: outcome.channel, cached: false };
}
