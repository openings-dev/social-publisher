import assert from 'node:assert/strict';
import test from 'node:test';

import { withdrawDirect } from '../src/modules/publishing/withdraw-direct.mjs';

const jobId = 'gh_0123456789abcdef01234567';
const canonical = `https://openings.dev/jobs/${jobId}`;
const did = 'did:plc:abcdefghijklmnopqrstuvwx';
const rkey = '3abcdefghijkm';
const collection = 'app.bsky.feed.post';
const cid = 'bafy' + 'x'.repeat(55);
const handle = 'openingshq.bsky.social';
const bluesky = {
  jobId, status: 'published', uri: `at://${did}/${collection}/${rkey}`, cid,
  url: `https://bsky.app/profile/${handle}/post/${rkey}`,
};
const mastodon = {
  jobId, status: 'reconciled', id: '123456', url: 'https://mastodon.social/@openingshq/123456',
};

const env = {
  BLUESKY_IDENTIFIER: 'fixture@example.invalid',
  BLUESKY_APP_PASSWORD: 'fixture-password',
  MASTODON_ACCESS_TOKEN: 'fixture-token',
};
const session = { did, handle, accessJwt: 'fixture-jwt' };
const record = { uri: bluesky.uri, cid, value: { embed: { external: { uri: canonical } } } };
const account = { id: '567', acct: 'openingshq' };
const post = { id: mastodon.id, url: mastodon.url, account, content: `<p><a href="${canonical}">job</a></p>` };

function mock(...responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), ...options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'number') return new Response(null, { status: next });
    if (next instanceof Response) return next;
    return Response.json(next);
  };
  return { env, fetchImpl, calls };
}

test('Bluesky matches the session, record and listing, then deletes only the verified CID', async () => {
  const io = mock(session, record, {});
  assert.equal(await withdrawDirect('bluesky', bluesky, io), 'deleted');
  const [login, read, deletion] = io.calls;
  assert.deepEqual(io.calls.map(c => c.method), ['POST', 'GET', 'POST']);
  assert.equal(login.url, 'https://bsky.social/xrpc/com.atproto.server.createSession');
  assert.deepEqual(JSON.parse(login.body), { identifier: env.BLUESKY_IDENTIFIER, password: env.BLUESKY_APP_PASSWORD });
  assert.equal(login.headers.Authorization, undefined);
  assert.equal(read.headers.Authorization, 'Bearer fixture-jwt');
  const url = new URL(read.url);
  assert.equal(url.origin + url.pathname, 'https://bsky.social/xrpc/com.atproto.repo.getRecord');
  assert.deepEqual(Object.fromEntries(url.searchParams), { repo: did, collection, rkey });
  assert.equal(deletion.url, 'https://bsky.social/xrpc/com.atproto.repo.deleteRecord');
  assert.equal(deletion.headers.Authorization, 'Bearer fixture-jwt');
  assert.deepEqual(JSON.parse(deletion.body), { repo: did, collection, rkey, swapRecord: cid });
  assert.ok(io.calls.every(c => !c.url.includes('fixture') && c.redirect === 'error' && c.signal));
});

test('Mastodon checks both the authenticated and posting account before deleting', async () => {
  const io = mock(account, post, { id: post.id });
  assert.equal(await withdrawDirect('mastodon', mastodon, io), 'deleted');
  assert.deepEqual(io.calls.map(c => [c.method, c.url]), [
    ['GET', 'https://mastodon.social/api/v1/accounts/verify_credentials'],
    ['GET', 'https://mastodon.social/api/v1/statuses/123456'],
    ['DELETE', 'https://mastodon.social/api/v1/statuses/123456'],
  ]);
  assert.ok(io.calls.every(c => c.headers.Authorization === 'Bearer fixture-token' && c.redirect === 'error' && c.signal));
});

test('invalid state, credentials and origins fail before any requests', async () => {
  for (const [channel, receipt, overrides] of [
    ['bluesky', { ...bluesky, jobId: 'invalid' }],
    ['bluesky', { ...bluesky, uri: bluesky.uri + '?bad' }],
    ['bluesky', { ...bluesky, cid: null }],
    ['bluesky', { ...bluesky, url: bluesky.url + '/other' }],
    ['bluesky', bluesky, { BLUESKY_SERVICE_URL: 'https://bsky.social@other.invalid' }],
    ['bluesky', bluesky, { BLUESKY_APP_PASSWORD: '' }],
    ['mastodon', { ...mastodon, id: '../123456' }],
    ['mastodon', { ...mastodon, url: 'https://else.invalid/@openingshq/123456' }],
    ['mastodon', { ...mastodon, status: 'failed' }],
    ['mastodon', mastodon, { MASTODON_BASE_URL: 'https://mastodon.social/?other' }],
    ['mastodon', mastodon, { MASTODON_ACCESS_TOKEN: 'bad\nvalue' }],
    ['mastodon', mastodon, { MASTODON_ACCESS_TOKEN: '' }],
  ]) {
    const io = mock();
    assert.equal(await withdrawDirect(channel, receipt, { ...io, env: { ...env, ...overrides } }), 'blocked');
    assert.equal(io.calls.length, 0);
  }
  const io = mock();
  assert.equal(await withdrawDirect('instagram', mastodon, io), 'unsupported');
  assert.equal(io.calls.length, 0);
});

test('a mismatched identity, edited record or different job blocks the delete', async () => {
  for (const [channel, receipt, replies] of [
    ['bluesky', bluesky, [{ ...session, did: 'other' }]],
    ['bluesky', bluesky, [{ ...session, handle: 'other.bsky.social' }]],
    ['bluesky', bluesky, [session, { ...record, cid: 'changed' }]],
    ['bluesky', bluesky, [session, { ...record, uri: 'other' }]],
    ['bluesky', bluesky, [session, { ...record, value: {} }]],
    ['mastodon', mastodon, [{ ...account, acct: 'other' }]],
    ['mastodon', mastodon, [account, { ...post, id: '99' }]],
    ['mastodon', mastodon, [account, { ...post, account: { id: '99' } }]],
    ['mastodon', mastodon, [account, { ...post, url: 'https://else.invalid/' }]],
    ['mastodon', mastodon, [account, { ...post, reblog: {} }]],
    ['mastodon', mastodon, [account, { ...post, content: `<a href="${canonical}1">other</a>` }]],
  ]) {
    const io = mock(...replies);
    assert.equal(await withdrawDirect(channel, receipt, io), 'blocked');
    assert.equal(io.calls.length, replies.length);
  }
});

test('absent posts are idempotent, including races, without treating login errors as absence', async () => {
  for (const [channel, receipt, replies, expected] of [
    ['bluesky', bluesky, [session, Response.json({ error: 'RecordNotFound' }, { status: 400 })], 'absent'],
    ['bluesky', bluesky, [session, 404], 'absent'],
    ['bluesky', bluesky, [session, record, 404], 'absent'],
    ['bluesky', bluesky, [session, record, Response.json({ error: 'InvalidSwap' }, { status: 400 })], 'blocked'],
    ['mastodon', mastodon, [account, 404], 'absent'],
    ['mastodon', mastodon, [account, post, 404], 'absent'],
    ['mastodon', mastodon, [404], 'blocked'],
    ['bluesky', bluesky, [401], 'blocked'],
    ['mastodon', mastodon, [account, 403], 'blocked'],
    ['mastodon', mastodon, [account, 302], 'blocked'],
    ['bluesky', bluesky, [429], 'retry'],
    ['mastodon', mastodon, [account, post, 503], 'retry'],
    ['mastodon', mastodon, [account, post, { id: 'wrong' }], 'retry'],
    ['bluesky', bluesky, [new Error('fixture-password')], 'retry'],
  ]) {
    const io = mock(...replies);
    assert.equal(await withdrawDirect(channel, receipt, io), expected);
    assert.equal(io.calls.length, replies.length);
  }
});

test('a repeated request rechecks the record, even when using the same short-lived session', async () => {
  const io = mock(session, record, {}, 404);
  assert.equal(await withdrawDirect('bluesky', bluesky, io), 'deleted');
  assert.equal(await withdrawDirect('bluesky', bluesky, io), 'absent');
  assert.deepEqual(io.calls.map(c => c.method), ['POST', 'GET', 'POST', 'GET']);
});
