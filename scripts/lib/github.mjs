import { run } from './spawn.mjs';
import { directEnv, githubApiReachable } from './cross-egress.mjs';
import { semverOf } from './version.mjs';

/**
 * Asking GitHub for a release tag, over the best channel available (issue #8).
 *
 * WHY THE CHANNEL MATTERS
 * -----------------------
 * Anonymous GitHub REST is capped at 60 requests/hour/IP. Measured 2026-12-09
 * on this machine, mid-round:
 *
 *   $ curl -s https://api.github.com/rate_limit
 *   {"limit": 60, "remaining": 0, "used": 60}
 *
 *   $ gh api rate_limit --jq '.resources.core'
 *   {"limit":5000,"remaining":4944,"used":56}
 *
 * So the same question was answerable and unanswerable at the same moment,
 * depending only on whether a credential was used. The three binary tool repos
 * a round asks about were therefore reported `unverified` forever.
 *
 * Worse than the missing answer was the MISDIAGNOSIS: every non-200 was folded
 * into `null`, so the report said "network or metadata unreachable" when the
 * truth was "quota exhausted, resets at 18:12". One sends the reader to check
 * their connection; the other has a next step.
 *
 * THE ORDER, AND WHY
 * ------------------
 *   1. `gh api` when the CLI exists and is authenticated -- it is the credential
 *      the operator already set up, and it needs no token plumbing.
 *   2. `GH_TOKEN` / `GITHUB_TOKEN` over plain REST -- the documented CI path.
 *   3. Anonymous REST -- worth trying, but its failure is reported accurately.
 *
 * A failed AUTHENTICATED attempt does not silently fall through to anonymous:
 * that would spend the scarce budget to answer a question already answered, and
 * it would report the anonymous result as if it were the whole story.
 *
 * AND WHEN THE PROXY IS THE ONE THAT BREAKS
 * -----------------------------------------
 * A fifth thing decides the SHAPE of every attempt: whether GitHub answers
 * directly from this machine (`cross-egress.mjs`, measured 2026-12-15). When it
 * does, GitHub children get an environment without the proxy variables, so a
 * broken egress cannot make every lookup fail while the same lookup typed by
 * hand at a prompt succeeds. The probe is once per process and is skipped when
 * GitHub does not answer directly.
 */

/** The reason when no credential source exists at all. */
export const NO_CREDENTIAL = '没有可用的 GitHub 通道（gh 未登录且无 GH_TOKEN）；'
  + '匿名配额仅 60/h，请先 gh auth login 或设置 GH_TOKEN';

/** One GitHub release lookup: `{ version, reason }`, never a bare null. */
export async function githubRelease(repo, deps = {}) {
  // The probe is defaulted from the seam this call was given, so a caller that
  // injects its transport never starts a real request, and the correction the
  // probe exists for is measured once rather than once per channel.
  const d = { ...GITHUB_DEPS, ...deps, reach: null };
  d.reach = d.egress || (() => apiReachable(d));
  const failures = [];
  const outcome = await runChannels(CHANNELS, d, repo, failures);
  return outcome || noAnswer(failures);
}

/** The probe, over whichever `run` the caller injected (the real one by default). */
function apiReachable(d) {
  return githubApiReachable({ run: d.runProbe || run });
}

/**
 * Try each channel in turn, collecting failures.
 *
 * Returns the first answer, or null when every channel either failed or was
 * unavailable. The collector is passed in so the caller keeps the failures for
 * `noAnswer` without this loop having to return two things.
 */
async function runChannels(channels, d, repo, failures) {
  for (const channel of channels) {
    const outcome = await tryChannel(channel, d, repo);
    // The RAW tag travels with the answer: release asset URLs are built from
    // it (`v2.16.1`), and a parsed `2.16.1` is a 404 (measured 2026-12-11).
    if (outcome.answered) return { version: outcome.version, reason: '', channel: outcome.channel, raw: outcome.raw };
    if (outcome.attempted) failures.push(outcome);
    if (outcome.stop) return null;
  }
  return null;
}

/**
 * One channel's attempt, labelled with its own name.
 *
 * The three facts the loop needs are named rather than inferred, because
 * reading them off the outcome inline cost three branches in the loop:
 *   answered  -> a version came back, stop and use it
 *   attempted -> a failure with a reason, worth reporting
 *   stop      -> an authenticated channel failed, so anonymous is not tried
 *
 * `unavailable` is checked BEFORE `answered` because the channels spread
 * `{ available: true, ... }` into their answer: an unavailable channel has no
 * version to answer with, and asking that question first would stop the chain
 * on a channel that was never tried.
 */
async function tryChannel(channel, d, repo) {
  const named = channel(d);
  const outcome = await named.ask(repo);
  // A channel that could not even start is not an answer; try the next one.
  if (!outcome.available) return { answered: false, attempted: false, stop: false, channel: named.name };
  if (outcome.version) return { answered: true, version: outcome.version, channel: named.name, raw: outcome.raw };
  return {
    answered: false,
    attempted: true,
    // Falling through to anonymous would spend the scarce budget re-asking a
    // question the credential already settled.
    stop: named.name !== 'anonymous',
    reason: outcome.reason,
    channel: named.name,
  };
}

/**
 * The answer when every usable channel failed.
 *
 * With no credential, an anonymous network failure is reported ALONGSIDE the
 * advice that would avoid the limit: the connection problem and the missing
 * login are not alternatives, and only one of them has a next step.
 */
function noAnswer(failures) {
  const authenticated = failures.filter((row) => row.channel !== 'anonymous');
  const last = authenticated[authenticated.length - 1] || failures[failures.length - 1];
  if (!last) return { version: '', reason: NO_CREDENTIAL, channel: '' };
  const reason = authenticated.length ? last.reason : `${last.reason}；${NO_CREDENTIAL}`;
  return { version: '', reason, channel: last.channel };
}

/**
 * The channels, in the order they are tried.
 *
 * Written as a table so adding a credential source costs a row: spelled as an
 * if-chain this measured CCN 7 against the project's ceiling of 5.
 */
const CHANNELS = [fetchChannel, ghCliChannel, tokenChannel, anonymousChannel];

/**
 * An explicitly injected `fetch` -- how tests exercise this module, and how a
 * host that already has an HTTP client avoids a curl dependency.
 *
 * It is FIRST because an injected transport is a deliberate choice by the
 * caller; falling back to curl would make the seam a lie. It is only offered
 * when the caller supplies one, so production order is unchanged.
 */
function fetchChannel(d) {
  return {
    name: 'fetch',
    async ask(repo) {
      if (!d.fetchImpl) return { available: false };
      const curl = (url) => viaFetch(url, d.fetchImpl);
      return { available: true, ...(await restRelease(repo, {}, { ...d, curl })) };
    },
  };
}

/** One GET through the injected `fetch`, shaped like `runCurl`'s answer. */
async function viaFetch(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/vnd.github+json' } });
    const body = JSON.stringify(await res.json());
    return { status: res.status || (res.ok ? 200 : 0), body, json: JSON.parse(body), error: '' };
  } catch (error) {
    return { status: 0, body: '', json: null, error: error.message };
  }
}

const GITHUB_DEPS = {
  hasGh: () => Boolean(run('gh', ['--version'], { timeout: 10000 }).status === 0),
  runGh: (args, env) => run('gh', args, { timeout: 30000, env }),
  token: () => process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
  curl: null,
  // `null` until `githubRelease` fills it: the reachability probe decides once
  // per process whether GitHub is asked through the proxy (`cross-egress.mjs`),
  // and a bare `githubRelease()` in one call never probes twice.
  reach: null,
  egress: null,
  runProbe: null,
};

/** One reachability probe per process; `resetEgress()` forgets it for tests. */
let reachable = null;

/**
 * Does GitHub answer DIRECTLY in this process, or must its traffic use the proxy?
 *
 * Cached for the life of the process: the answer is a property of this machine's
 * egress, not of the repository, and a probe per lookup would double the cost of
 * a round that already talks to eight sources. A probe that THROWS is read as
 * "proxy is fine, go direct" -- the failure it would produce is already reported
 * accurately, so the conservative default is the one users can diagnose.
 */
function reachableOnce(d) {
  if (reachable === null) {
    try {
      reachable = Boolean(d.egress ? d.egress() : d.reach());
    } catch {
      reachable = true;
    }
  }
  return reachable;
}

/** The environment a GitHub child should get, given this process's egress. */
/**
 * The environment a GitHub child should get, given where GitHub DOES answer.
 *
 * The direction of this ternary is the whole fix, and it was written backwards
 * first: "GitHub answers directly" means the child must be made to go DIRECT
 * (proxy variables removed); "GitHub does not answer directly" means the proxy
 * may be the only route, so the child inherits it unchanged.
 *
 * Measured 2026-12-15, ABBA, 10 calls per arm, this machine: with the proxy
 * variables removed 10/10 `gh api` calls answered; inheriting them, 2/10.
 */
function egressEnv(d) {
  // Only this process's own proxy variables are overridden. A caller's explicit
  // `env` is theirs, and silently rewriting it would hide their choice.
  return reachableOnce(d) ? directEnv() : undefined;
}

/**
 * Forget the cached egress answer, so the next lookup probes again.
 *
 * The probe is a network round trip, and a process whose first probe ran while
 * the proxy was briefly down would otherwise go direct for its whole lifetime.
 */
export function resetEgress() {
  reachable = null;
}

/** `gh api`: the credential the operator already has. */
function ghCliChannel(d) {
  return {
    name: 'gh',
    async ask(repo) {
      if (!d.hasGh()) return { available: false };
      const r = d.runGh(['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'], egressEnv(d));
      // `gh api --jq .tag_name` is the one channel that knows the raw tag; REST
      // without --jq would too, but curl is not asked for the field.
      return { available: true, ...ghTagVerdict(r) };
    },
  };
}

/** `GH_TOKEN`/`GITHUB_TOKEN` over REST. */
function tokenChannel(d) {
  return {
    name: 'token',
    async ask(repo) {
      const token = d.token();
      if (!token) return { available: false };
      return { available: true, ...(await restRelease(repo, { authorization: `Bearer ${token}` }, d, true)) };
    },
  };
}

/** Anonymous REST: the fallback, and the one whose 403 must be named. */
function anonymousChannel(d) {
  return {
    name: 'anonymous',
    ask: async (repo) => ({ available: true, ...(await restRelease(repo, {}, d, true)) }),
  };
}

/**
 * A REST release lookup with an explicit verdict per outcome.
 *
 * Synchronous because `run` is (`spawnSync`); `curl` is used rather than the
 * global `fetch` so the HTTP status and rate-limit headers are available --
 * `fetch` behind a redirect or with an opaque error loses both, and both are
 * the evidence this function exists to report.
 *
 * `githubTraffic` says this request goes to a GitHub endpoint, so the egress
 * policy applies; the injected test transports are not given an `env` at all.
 */
async function restRelease(repo, headers, d, githubTraffic = false) {
  const curl = d.curl || runCurl;
  const env = githubTraffic ? egressEnv(d) : undefined;
  const r = await curl(`https://api.github.com/repos/${repo}/releases/latest`, headers, env);
  if (r.json?.tag_name) return { version: semverOf(r.json.tag_name), reason: '', raw: r.json.tag_name };
  return { version: '', reason: restFailureReason(r) };
}

/**
 * The reason a REST call produced no tag, in words that lead somewhere.
 *
 * A first-match table rather than an if-chain: the chain measured CCN 9 against
 * this project's ceiling of 5, and each row is one failure mode that needs its
 * own next step.
 */
const REST_FAILURES = [
  {
    when: (r) => r.status === 403 && /rate limit/i.test(r.body || ''),
    // The distinction issue #8 is about: a quota, not a network fault. Saying
    // "unreachable" here sends the reader to check their connection instead of
    // their credentials.
    reason: (r) => `GitHub 配额用尽（60/h，重置于 ${r.reset || '未知'}）；`
      + '请先 gh auth login 或设置 GH_TOKEN（认证后 5000/h）',
  },
  { when: (r) => r.status === 404, reason: () => '仓库或 release 不存在（404）' },
  { when: (r) => !r.status, reason: (r) => `网络不可达：${r.error || '连接失败'}` },
  { when: () => true, reason: (r) => `HTTP ${r.status}${r.body ? `：${String(r.body).slice(0, 120)}` : ''}` },
];

export function restFailureReason(r) {
  return REST_FAILURES.find((row) => row.when(r)).reason(r);
}

/** A `gh api` result as `{ version }` or `{ version: '', reason }`. */
function ghTagVerdict(r) {
  const text = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.status === 0 && text) return { version: semverOf(text), raw: text.split('\n')[0].trim() };
  return { version: '', reason: ghFailureReason(r, text) };
}

/** The reason a `gh api` call produced no tag. */
export function ghFailureReason(r, text) {
  if (/not logged in|authentication|GH_TOKEN/i.test(text)) return 'gh 未登录；请先 gh auth login';
  if (/rate limit/i.test(text)) return 'GitHub 配额用尽（gh 通道）；重置于下一小时';
  return `gh api 失败（退出码 ${r.status}）${text ? `：${text.slice(0, 120)}` : ''}`;
}

/**
 * One GET through curl, with the status and JSON body both kept.
 *
 * `curl` rather than `fetch` because the status code and the rate-limit reset
 * header are the diagnosis; `spawnSync` keeps this consistent with every other
 * probe in this codebase, which matters for the injected-timeout tests.
 */
export function runCurl(url, headers = {}, env = undefined) {
  const args = ['-sS', '--max-time', '20', '-w', '\n%{http_code}', '-H', 'accept: application/vnd.github+json'];
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  args.push(url);
  // `env` is undefined for callers that did not say: `run` then uses the
  // inherited environment, exactly as before this parameter existed.
  const r = run('curl', args, { timeout: 25000, env });
  return parseCurlOutput(r);
}

/** Turn curl's `-w '\n%{http_code}'` output into status + body + JSON. */
export function parseCurlOutput(r) {
  const raw = String(r.stdout || '');
  const cut = raw.lastIndexOf('\n');
  const body = cut >= 0 ? raw.slice(0, cut) : raw;
  return {
    status: Number(raw.slice(cut + 1).trim()) || 0,
    body,
    json: parseJsonOrNull(body),
    error: r.error?.message || '',
  };
}

/** `JSON.parse` without the throw. */
function parseJsonOrNull(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
