import assert from 'node:assert/strict';
import test from 'node:test';

import { checkPublicationAccess, readOnlyProbe } from '../src/cli/check-publication-access.mjs';

const jobId = 'gh_' + 'd'.repeat(24);
const canonical = 'https://openings.dev/jobs/' + jobId;
const did = 'did:plc:abcdefghijklmnopqrstuvwx';
const rkey = '3abcdefghijkm';
const uri = `at://${did}/app.bsky.feed.post/${rkey}`;
const cid = 'bafy' + 'x'.repeat(55);
const login = 'https://bsky.social/xrpc/com.atproto.server.createSession';
const urn = 'urn:li:share:79';
const accounts = {
  BLUESKY_IDENTIFIER: 'fixture@example.invalid', BLUESKY_APP_PASSWORD: 'fixture-pass',
  MASTODON_ACCESS_TOKEN: 'fixture-mastodon', THREADS_ACCESS_TOKEN: 'fixture-threads',
  INSTAGRAM_FACEBOOK_USER_ACCESS_TOKEN: 'fixture-instagram', INSTAGRAM_FACEBOOK_USER_ID: '21',
  META_GRAPH_VERSION: 'v24.0', LINKEDIN_ACCESS_TOKEN: 'fixture-linkedin',
  LINKEDIN_ORGANIZATION_ID: '41', LINKEDIN_API_VERSION: '202605',
};
const posts = {
  bluesky: { uri, cid, url: 'https://bsky.app/profile/openingshq.bsky.social/post/' + rkey },
  mastodon: { id: '10', url: 'https://mastodon.social/@openingshq/10' },
  threads: { id: '11', url: 'https://www.threads.com/@openingshq/post/test' },
  instagram: { id: '12', url: 'https://www.instagram.com/reel/test/' },
  linkedin: { id: 'a'.repeat(24), provider: 'buffer', url: 'https://www.linkedin.com/feed/update/' + urn },
  instagramStory: { id: '13', url: 'https://www.instagram.com/stories/openingshq/14/' },
  twitter: { id: '15', url: 'https://example.invalid/ignored' },
};
function fixture(channels = Object.keys(posts)) {
  const item = { jobId };
  const entry = {};
  for (const name of channels) {
    const result = { ...posts[name], status: 'published' };
    item[name] = { status: 'published', result, updatedAt: '2026-11-21T00:00:00Z' };
    entry[name] = result;
  }
  return { queue: { items: [item] }, publications: { jobs: { [jobId]: entry } }, env: accounts };
}

test('existing handlers verify ownership for five providers with only reads and one Bluesky login', async () => {
  const calls = [];
  const responses = {
    [login]: { did, handle: 'openingshq.bsky.social', accessJwt: 'fixture-jwt' },
    'https://bsky.social/xrpc/com.atproto.repo.getRecord': { uri, cid, value: { embed: { external: { uri: canonical } } } },
    'https://mastodon.social/api/v1/accounts/verify_credentials': { id: '20', acct: 'openingshq' },
    'https://mastodon.social/api/v1/statuses/10': { ...posts.mastodon, account: { id: '20' }, card: { url: canonical } },
    'https://graph.threads.net/v1.0/me': { id: '22', username: 'openingshq' },
    'https://graph.threads.net/v1.0/11': {
      id: '11', username: 'openingshq', owner: { id: '22' }, permalink: posts.threads.url, text: canonical,
    },
    'https://graph.facebook.com/v24.0/21': { id: '21', username: 'openingshq' },
    'https://graph.facebook.com/v24.0/12': {
      id: '12', username: 'openingshq', owner: { id: '21' }, permalink: posts.instagram.url,
      media_product_type: 'REELS', caption: canonical,
    },
    ['https://api.linkedin.com/rest/posts/' + encodeURIComponent(urn)]: {
      id: urn, author: 'urn:li:organization:41', lifecycleState: 'PUBLISHED', commentary: canonical,
    },
  };
  const result = await checkPublicationAccess({ ...fixture(), fetchImpl: async (url, options) => {
    const endpoint = url.split('?')[0];
    calls.push([endpoint, options.method, options.redirect]);
    return Response.json(responses[endpoint]);
  } });
  assert.deepEqual(calls, Object.keys(responses).map(path => [path, path === login ? 'POST' : 'GET', 'error']));
  assert.deepEqual(result, { verified: 5, channels: {
    bluesky: 'verified', mastodon: 'verified', threads: 'verified', instagram: 'verified', linkedin: 'verified',
  } });
});

test('only the newest available receipt is checked once, even when the queue is unordered', async () => {
  const state = fixture(['threads']);
  const older = structuredClone(state.queue.items[0]);
  older.jobId = 'gh_' + '1'.repeat(24);
  older.threads.updatedAt = '2026-10-10T00:00:00Z';
  older.threads.result.id = '99';
  state.queue.items.push(older);
  const paths = [];
  const report = await checkPublicationAccess({ ...state, fetchImpl: async url => {
    paths.push(new URL(url).pathname);
    return paths.length === 1 ? Response.json({ id: '22', username: 'openingshq' }) : new Response(null, { status: 404 });
  } });
  assert.deepEqual(paths, ['/v1.0/me', '/v1.0/11']);
  assert.equal(report.channels.threads, 'absent');
  assert.equal(report.channels.bluesky, 'no_receipt');
  assert.equal(report.verified, 0);
});

test('credentials, provider errors and mismatched authors are never logged or treated as verified', async () => {
  const result = await checkPublicationAccess({ ...fixture(), env: { ...accounts, INSTAGRAM_FACEBOOK_USER_ACCESS_TOKEN: '' },
    fetchImpl: async url => {
      if (url.includes('linkedin.com')) return Response.json({ id: urn, author: 'urn:li:organization:99' });
      if (url.includes('threads.net')) return Response.json({ id: '22', username: 'other' });
      throw new Error('fixture-jwt ' + jobId);
    } });
  assert.deepEqual(result, { verified: 0, channels: {
    bluesky: 'retry', mastodon: 'retry', threads: 'blocked', instagram: 'unsupported', linkedin: 'blocked',
  } });
});

test('the transport rejects non-official origins, redirects, method overrides and unverified writes before I/O', async () => {
  let attempts = 0;
  for (const [url, options] of [
    ['https://bsky.social.other.invalid/lookup', {}],
    ['https://user@bsky.social/lookup', {}],
    ['https://bsky.social:8888/lookup', {}],
    ['http://bsky.social/lookup', {}],
    ['https://mastodon.social/api/v1/accounts/verify_credentials', {}],
    [login + '?extra=yes', { method: 'POST' }],
    [login + '/extra', { method: 'POST' }],
    [login, { method: 'POST', redirect: 'follow' }],
    [login + '?method=DELETE', {}],
    [login, { headers: { 'X-HTTP-Method-Override': 'DELETE' } }],
    ['https://bsky.social/xrpc/com.atproto.repo.deleteRecord', { method: 'POST', body: '{}' }],
    [login, { method: 'DELETE' }], [login, { method: 'PUT' }], [login, { method: 'PATCH' }],
  ]) {
    const probe = readOnlyProbe('bluesky', posts.bluesky, async () => { attempts++; });
    await assert.rejects(probe.fetchImpl(url, { method: 'GET', redirect: 'error', ...options }));
    assert.equal(probe.outcome('deleted'), 'blocked');
  }
  assert.equal(attempts, 0);
});

test('a different target cannot be marked verified after a successful read', async () => {
  let requests = 0;
  const probe = readOnlyProbe('mastodon', posts.mastodon, async () => {
    requests++;
    return Response.json({ id: '10' });
  });
  await probe.fetchImpl('https://mastodon.social/api/v1/statuses/10', { method: 'GET', redirect: 'error' });
  assert.equal(probe.outcome('deleted'), 'blocked');
  await assert.rejects(probe.fetchImpl('https://mastodon.social/api/v1/statuses/20', { method: 'DELETE', redirect: 'error' }));
  assert.equal(probe.outcome('deleted'), 'blocked');
  assert.equal(requests, 1);
});
