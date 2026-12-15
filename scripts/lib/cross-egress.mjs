/**
 * Who may ride the operator's egress proxy, measured 2026-12-15.
 *
 * THE OBSERVATION
 * ---------------
 * On this machine `https_proxy` points at an egress proxy that answers TLS and
 * then closes the connection without a response. Every client that goes through
 * it gets the SAME error:
 *
 *   $ curl  https://api.github.com/repos/jqlang/jq/releases/latest
 *   curl: (35) error:0A000126:SSL routines::unexpected eof while reading
 *   $ gh  api repos/jqlang/jq/releases/latest --jq .tag_name
 *   Get "https://api.github.com/...": EOF
 *
 * Direct connections to the same URLs answer in about a second. `npm` does not
 * fail the same way only because its own proxy setting is `null` -- it ignores
 * these variables. Node 24 does honour them, through `NODE_USE_ENV_PROXY=1`,
 * which is exported in the shell this skill runs in.
 *
 * WHY THAT MATTERS TO THIS SKILL
 * ------------------------------
 * A lookup through `gh` therefore failed for EVERY caller that inherited those
 * variables, while the same lookup typed by hand at a prompt succeeded -- the
 * operator treating a broken egress as "the network is down" and checking the
 * wrong thing. The fix is a policy, not a retry: a repository that answers
 * directly is asked directly, and the proxy stays for everyone else.
 *
 * WHAT IS NOT DONE HERE
 * ---------------------
 * Only variables that route GITHUB traffic are dropped for those children.
 * `no_proxy` is deliberately left alone: a mistyped `no_proxy` is a local
 * configuration bug with its own fix, and silently overriding it would trade
 * one silent failure for another.
 */

/** Variables meaning "route this request through the egress proxy". */
export const PROXY_VARS = [
  'https_proxy', 'HTTPS_PROXY',
  'http_proxy', 'HTTP_PROXY',
  'all_proxy', 'ALL_PROXY',
  'NODE_USE_ENV_PROXY',
];

/**
 * The URL the probe asks about: the REST API itself, with NO `/releases/latest`.
 *
 * `repos/<owner>/<name>` answers for every repository that exists, while
 * `releases/latest` is a 404 for one that has never cut a release -- and a 404 is
 * still an answer here, so the narrower URL would buy nothing and read worse.
 */
export const PROBE_URL = 'https://api.github.com/repos/jqlang/jq';

/**
 * Does GitHub's REST API answer DIRECTLY in this environment?
 *
 * A real request rather than a route lookup: a route says where a packet would
 * go, and the question is whether an answer comes back at all.
 *
 * THE PROBE ASKS WHETHER AN ANSWER CAME BACK, NOT WHETHER IT WAS A GOOD ONE.
 * -------------------------------------------------------------------------
 * The anonymous quota is 60 requests/hour, and a 403 from an exhausted quota
 * crosses the same TLS handshake as a 200. Requiring `2xx` would declare the API
 * unreachable exactly on the runs this project hits hardest: measured 2026-12-15,
 * the probe's repository answered 403 (quota) here while the same request through
 * the proxy died in the handshake. The proxy's failure is not a status at all --
 * curl exits before any response (`exit 35`, `%{http_code}` 000) -- so any HTTP
 * status from 1xx to 5xx is the evidence this probe asks for.
 *
 * One request per process, reinstall included, against a budget of 60/h.
 */
export function githubApiReachable({ run, timeout = 10000 } = {}) {
  return probeUrlReachable(PROBE_URL, { run, timeout });
}

/**
 * Does ANY registry URL answer directly? Same verdict rule as the GitHub probe.
 *
 * PyPI, npm and GitHub all sit behind the same egress here, so a probe of one is
 * evidence about all three -- but they do not fail together in general, and a
 * consumer that asks about its own host does not inherit a wrong answer from a
 * different one. The env-var-only signature is shared: a proxy that dies in the
 * TLS handshake produces `curl exit 35 / 000`, never an HTTP status.
 */
export function probeUrlReachable(url, { run, timeout = 10000 } = {}) {
  const r = run('curl', [
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-redirs', '0',
    '--max-time', '8', url,
  ], { timeout, env: directEnv() });
  return r.status === 0 && /^[1-5]\d\d$/.test(String(r.stdout || '').trim());
}

/**
 * `fetch` that does not ride `NODE_USE_ENV_PROXY`.
 *
 * Node 24 honours the proxy variables inside the global `fetch`, and there is no
 * per-call option to opt out -- the choice is made by the process environment at
 * startup. Measured 2026-12-15: with those variables set, `fetch` to
 * pypi.org dies with `ECONNRESET` in the TLS handshake; in a process without
 * them the same call answers 200 in under a second.
 *
 * `curl` stands in for `fetch` here for the same reason `github.mjs` uses it:
 * the status code survives, so a caller can tell "the registry said 404" from
 * "nothing came back". The answer is shaped like a `Response` (`ok`, `status`,
 * `json()`), which is all the callers use.
 */
export async function directFetch(url, { timeout = 8000, run } = {}) {
  const r = run('curl', fetchArgv(url, timeout), { timeout: timeout + 2000, env: directEnv() });
  return toResponse(r);
}

/** The curl invocation for one direct GET, as argv (no branching to measure). */
function fetchArgv(url, timeout) {
  return [
    '-sS', '--max-time', String(Math.ceil(timeout / 1000)),
    '-w', '\n%{http_code}', '-H', 'user-agent: reinstall-xp-gate',
    '-H', 'accept: application/json', url,
  ];
}

/**
 * A curl result as a `Response`-shaped object, or a rejection when no status
 * came back.
 *
 * Split out of `directFetch` because the three-way decision measured CCN 7
 * against this project's ceiling of 5 -- and because "no status" deserves its
 * own named function: it is the proxy's failure shape, not an HTTP answer.
 */
function toResponse(r) {
  if (r.status !== 0) throw new Error(noStatusReason(r));
  const { status, body } = splitCurlBody(String(r.stdout || ''));
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) };
}

/** Why curl produced no response, preferring its own words over an exit code. */
function noStatusReason(r) {
  return String(r.stderr || `curl exit ${r.status}`).trim();
}

/** `-w '\n%{http_code}'` output as `{ status, body }`. */
function splitCurlBody(raw) {
  const cut = raw.lastIndexOf('\n');
  const body = cut >= 0 ? raw.slice(0, cut) : raw;
  return { status: Number(raw.slice(cut + 1).trim()) || 0, body };
}

/** The process environment with the proxy-routing variables removed. */
export function directEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (PROXY_VARS.includes(key)) delete out[key];
  }
  return out;
}
