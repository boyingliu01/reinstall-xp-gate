import test from 'node:test';
import assert from 'node:assert/strict';

import { githubRelease, restFailureReason, ghFailureReason } from '../scripts/lib/github.mjs';

/**
 * Issue #8: anonymous GitHub REST is capped at 60 requests/hour/IP.
 *
 * Measured 2026-12-09 on this machine, simultaneously:
 *
 *   curl api.github.com/rate_limit  -> {"limit": 60, "remaining": 0, "used": 60}
 *   gh api rate_limit              -> {"limit":5000,"remaining":4944,"used":56}
 *
 * So the three binary tool repos were answerable and unanswerable at the same
 * moment, depending only on whether a credential was used -- and every non-200
 * was folded into "network or metadata unreachable", which sends the reader to
 * check their connection instead of their login.
 */

const GH_OK = { status: 0, stdout: 'v2.16.1\n', stderr: '', error: null };

/** A channel set where nothing but what the case names is available. */
function channels(options) {
  // Defaults are read off a plain object, not destructured in the signature:
  // lizard counts each destructuring default as a branch, which put this helper
  // at CCN 7 against the same ceiling the sources are held to.
  const { gh, token, fetchImpl, curl } = options || {};
  return {
    hasGh: () => Boolean(gh),
    runGh: () => gh || { status: 1, stdout: '', stderr: 'not logged in' },
    token: () => token || '',
    fetchImpl: fetchImpl || null,
    curl: curl || noTransport,
  };
}

/** The anonymous channel is available here, but has nowhere to send a request. */
const noTransport = () => ({ status: 0, body: '', json: null, error: 'no transport' });

test('the authenticated gh channel answers first, and anonymous is never asked', async () => {
  const asked = [];
  const r = await githubRelease('hadolint/hadolint', channels({
    gh: GH_OK,
    curl: (url) => { asked.push(url); return { status: 403, body: 'rate limit', json: null }; },
  }));
  assert.equal(r.version, '2.16.1');
  assert.equal(r.channel, 'gh');
  assert.deepEqual(asked, [], 'anonymous REST must not be spent on a question already answered');
});

test('GH_TOKEN over REST is used when gh is not available', async () => {
  let sentHeader = '';
  const r = await githubRelease('gitleaks/gitleaks', channels({
    token: 'tok-123',
    curl: (url, headers) => {
      sentHeader = Object.values(headers || {}).join(',');
      return { status: 200, body: '{"tag_name":"v8.30.1"}', json: { tag_name: 'v8.30.1' } };
    },
  }));
  assert.equal(r.version, '8.30.1');
  assert.equal(r.channel, 'token');
  assert.match(sentHeader, /tok-123/);
});

test('an injected fetch is a deliberate transport and wins over curl', async () => {
  const r = await githubRelease('a/b', channels({
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ tag_name: 'v9.9.9' }) }),
  }));
  assert.equal(r.version, '9.9.9');
  assert.equal(r.channel, 'fetch');
});

test('no credential at all falls back to anonymous, and says so', async () => {
  const r = await githubRelease('a/b', channels({
    curl: () => ({ status: 200, body: '{"tag_name":"v1.0.0"}', json: { tag_name: 'v1.0.0' } }),
  }));
  assert.equal(r.version, '1.0.0');
  assert.equal(r.channel, 'anonymous');
});

test('a rate-limited anonymous call reports the quota, not "network unreachable"', async () => {
  // The misdiagnosis issue #8 is about: same empty answer, wrong next step.
  const reason = restFailureReason({
    status: 403,
    body: '{"message":"API rate limit exceeded for 1.2.3.4."}',
    reset: '18:12',
  });
  assert.match(reason, /配额用尽/);
  assert.match(reason, /60\/h/);
  assert.match(reason, /18:12/, 'the reset time must be reported');
  assert.match(reason, /gh auth login/, 'and the next step must be named');
  assert.doesNotMatch(reason, /网络不可达/);
});

test('a genuine network failure still reads as a network failure', () => {
  const reason = restFailureReason({ status: 0, body: '', error: 'Could not resolve host' });
  assert.match(reason, /网络不可达/);
  assert.match(reason, /Could not resolve host/);
});

test('404 and other statuses are distinguished instead of collapsing to one message', () => {
  assert.match(restFailureReason({ status: 404, body: '{"message":"Not Found"}' }), /不存在/);
  assert.match(restFailureReason({ status: 500, body: 'boom' }), /HTTP 500/);
});

test('a gh phrase for an unauthenticated CLI is actionable', () => {
  const reason = ghFailureReason({ status: 4, stderr: 'not logged in to any GitHub hosts' }, 'not logged in');
  assert.match(reason, /gh auth login/);
});

test('a failed authenticated call does NOT silently fall through to anonymous', async () => {
  // Falling through would spend the scarce anonymous budget to re-ask a
  // question the credential already answered, and would report the anonymous
  // answer as though it were the whole story.
  let anonymousAsked = false;
  const r = await githubRelease('a/b', channels({
    gh: { status: 1, stdout: '', stderr: 'HTTP 404: Not Found', error: null },
    curl: () => { anonymousAsked = true; return { status: 200, body: '{"tag_name":"v0.0.1"}', json: { tag_name: 'v0.0.1' } }; },
  }));
  assert.equal(r.version, '');
  assert.equal(r.channel, 'gh');
  assert.equal(anonymousAsked, false);
});

test('when no channel is usable the reason names the missing credential', async () => {
  // No gh, no token, and no anonymous transport either: there is no channel to
  // blame for a network problem, so the reason must name the missing credential.
  const r = await githubRelease('a/b', {
    hasGh: () => false,
    runGh: () => ({ status: 1, stdout: '', stderr: 'not logged in' }),
    token: () => '',
    fetchImpl: null,
    curl: () => ({ status: 0, body: '', json: null, error: 'no anonymous transport' }),
  });
  assert.equal(r.version, '');
  assert.match(r.reason, /gh 未登录|GH_TOKEN/);
  assert.match(r.reason, /匿名配额仅 60\/h/);
});
