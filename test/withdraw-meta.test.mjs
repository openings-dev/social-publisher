import assert from 'node:assert/strict';
import test from 'node:test';
import { withdrawMeta } from '../src/modules/publishing/withdraw-meta.mjs';

const env = {
  THREADS_ACCESS_TOKEN: 'threads-fixture',
  INSTAGRAM_FACEBOOK_USER_ACCESS_TOKEN: 'facebook-fixture',
  INSTAGRAM_ACCESS_TOKEN: 'instagram-login-fixture',
  INSTAGRAM_USER_ID: '9123',
  META_GRAPH_VERSION: 'v27.0',
};
const profile = { id: '9123', username: 'openingshq' };
const urls = {
  threads: 'https://www.threads.com/@openingshq/post/abc_123-XYZ',
  instagram: 'https://www.instagram.com/p/abc_123-XYZ/',
  instagramStory: 'https://www.instagram.com/stories/openingshq/1111111111111111111/',
};
const id = '18000123456789123';
const jobId = 'gh_0123456789abcdef01234567';
const canonical = 'https://openings.dev/jobs/' + jobId;
const confirm = { success: true, deleted_id: id };
const receipt = channel => ({ jobId, id, url: urls[channel], status: 'published' });
const media = channel => ({
  id, owner: { id: profile.id }, username: profile.username, permalink: urls[channel],
  ...(channel === 'threads' ? { text: 'New job\n' + canonical } : { caption: 'Apply\n' + canonical }),
  ...(channel === 'threads' ? {} : { media_product_type: channel === 'instagramStory' ? 'STORY' : 'FEED' }),
});
const error = (status, code, extra = {}) => Response.json({ error: { code, ...extra } }, { status });

async function run(channel, responses, expected, overrides = {}) {
  const calls = [];
  const result = await withdrawMeta(channel, overrides.receipt ?? receipt(channel), {
    env: { ...env, ...overrides.env },
    fetchImpl: async (url, options) => {
      const response = responses[calls.length];
      calls.push({ url: new URL(url), options });
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  assert.equal(result, expected);
  assert.equal(calls.length, responses.length);
  return calls;
}

for (const channel of Object.keys(urls)) {
  test(channel + ' verifies the Openings account and receipt before deleting via the official host', async () => {
    const calls = await run(channel, [profile, media(channel), confirm], 'deleted');
    const threads = channel === 'threads';
    const origin = threads ? 'https://graph.threads.net' : 'https://graph.facebook.com';
    const prefix = threads ? '/v1.0/' : '/v27.0/';
    assert.deepEqual(calls.map(c => c.options.method), ['GET', 'GET', 'DELETE']);
    assert.deepEqual(calls.map(c => c.url.pathname), [threads ? '/v1.0/me' : prefix + profile.id, prefix + id, prefix + id]);
    for (const { url, options } of calls) {
      assert.equal(url.origin, origin);
      assert.ok(!url.href.includes('fixture') && !url.searchParams.has('access_token'));
      assert.equal(options.headers.Authorization, threads ? 'Bearer threads-fixture' : 'Bearer facebook-fixture');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
    }
    assert.ok(calls[1].url.searchParams.get('fields').includes('owner'));
    assert.equal(calls[2].url.search, '');
  });
}

test('Reels support a Facebook Login professional account ID distinct from Instagram Login', async () => {
  const url = 'https://www.instagram.com/reel/clip_1/';
  await run('instagram', [profile, { ...media('instagram'), media_product_type: 'REELS', permalink: url }, confirm],
    'deleted', { receipt: { jobId, id, url }, env: { INSTAGRAM_USER_ID: '88', INSTAGRAM_FACEBOOK_USER_ID: profile.id } });
});

test('Instagram Login alone cannot delete posts or stories and is never forwarded to Facebook', async () => {
  for (const channel of ['instagram', 'instagramStory']) {
    await run(channel, [], 'unsupported', { env: { INSTAGRAM_FACEBOOK_USER_ACCESS_TOKEN: '' } });
  }
  await run('unknown', [], 'unsupported');
});

test('invalid IDs, ambiguous URLs and non-provider API overrides stop before any request', async () => {
  for (const value of [null, '', 123, '0', '01', '123/other', '1?x', '1\n', '12345678901234567890123456789012345']) {
    await run('threads', [], 'blocked', { receipt: { jobId, id: value, url: urls.threads } });
  }
  for (const url of [undefined, null, 'http://www.threads.com/@openingshq/post/abc',
    'https://www.threads.com/@someone/post/abc', 'https://www.threads.com.evil.test/@openingshq/post/abc',
    'https://a@threads.com/@openingshq/post/abc', urls.threads + '?foo=1', urls.threads + '/../../post/other']) {
    await run('threads', [], 'blocked', { receipt: { jobId, id, url } });
  }
  for (const THREADS_API_URL of ['https://evil.test', 'https://graph.threads.net/v1.0?x', 'https://name@graph.threads.net/v1.0']) {
    await run('threads', [], 'blocked', { env: { THREADS_API_URL } });
  }
  await run('threads', [], 'unsupported', { env: { THREADS_ACCESS_TOKEN: '' } });
  await run('instagram', [], 'blocked', { env: { INSTAGRAM_API_ORIGIN: 'https://evil.test' } });
  await run('instagram', [], 'blocked', { env: { INSTAGRAM_USER_ID: 'me' } });
  await run('instagram', [], 'blocked', { env: { META_GRAPH_VERSION: 'v27.0/other' } });
  await run('instagramStory', [], 'blocked', { receipt: receipt('instagram') });
});

test('identity, ownership, permalink and media type mismatches never reach DELETE', async () => {
  await run('threads', [{ ...profile, username: 'someone' }], 'blocked');
  await run('instagram', [{ ...profile, id: '99' }], 'blocked');
  for (const change of [{ id: '999' }, { owner: undefined }, { owner: { id: '99' } }, { username: 'someone' },
    { permalink: urls.threads + 'other' }, { permalink: 'https://evil.test/@openingshq/post/abc_123-XYZ' }]) {
    await run('threads', [profile, { ...media('threads'), ...change }], 'blocked');
  }
  await run('instagram', [profile, { ...media('instagram'), media_product_type: 'STORY' }], 'blocked');
  await run('instagramStory', [profile, { ...media('instagramStory'), media_product_type: 'FEED' }], 'blocked');
  await run('instagram', [profile, { ...media('instagram'), media_product_type: 'AD' }], 'unsupported');
});

test('receipts must refer to a published job and match the canonical URL on the live post', async () => {
  for (const change of [{ jobId: undefined }, { jobId: 'bad' }, { status: 'failed' }, { canonicalUrl: canonical + '1' }]) {
    await run('threads', [], 'blocked', { receipt: { ...receipt('threads'), ...change } });
  }
  await run('threads', [profile, { ...media('threads'), text: canonical + 'x' }], 'blocked');
  await run('threads', [profile, { ...media('threads'), link_attachment_url: canonical + 'x' }], 'blocked');
  await run('threads', [profile, { ...media('threads'), text: 'new job', link_attachment_url: canonical }, confirm], 'deleted');
  await run('instagram', [profile, { ...media('instagram'), caption: 'edited post with no URL' }], 'blocked');
  await run('instagramStory', [profile, { ...media('instagramStory'), caption: undefined }, confirm], 'deleted');
});

test('404 is idempotent only after identity, never for ambiguous Meta permission errors', async () => {
  const missing = () => new Response(null, { status: 404 });
  await run('threads', [missing()], 'blocked');
  await run('threads', [profile, missing()], 'absent');
  await run('instagramStory', [profile, media('instagramStory'), missing()], 'absent');
  await run('threads', [profile, error(400, 100, { error_subcode: 33 })], 'blocked');
  await run('threads', [profile, error(404, 190)], 'blocked');
  await run('instagram', [profile, media('instagram'), error(400, -1, { error_subcode: 2207073 })], 'unsupported');
});

test('deletion needs the exact receipt ID, and transient failures are retryable without leaking provider details', async () => {
  for (const outcome of [{ success: true }, { success: true, deleted_id: '999' }, { success: false, deleted_id: id }]) {
    await run('threads', [profile, media('threads'), outcome], 'blocked');
  }
  for (const response of [error(401, 190), error(403, 10), error(400, 200)]) {
    await run('threads', [profile, media('threads'), response], 'blocked');
  }
  for (const response of [error(429, 4), error(503, 1), error(400, 2, { is_transient: true }), new Error('private-fixture')]) {
    await run('threads', [profile, media('threads'), response], 'retry');
  }
});
