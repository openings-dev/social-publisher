import assert from 'node:assert/strict';
import test from 'node:test';
import { withdrawBuffer } from '../src/modules/publishing/withdraw-buffer.mjs';

const env = {
  LINKEDIN_ACCESS_TOKEN: 'test-fixture',
  LINKEDIN_API_VERSION: '202608',
  LINKEDIN_ORGANIZATION_ID: '123',
};
const urn = 'urn:li:share:7561234567890123456';
const jobId = 'gh_0123456789abcdef01234567';
const canonical = `https://openings.dev/jobs/${jobId}`;
const post = { id: urn, author: 'urn:li:organization:123', lifecycleState: 'PUBLISHED',
  commentary: `View the listing: ${canonical}\n#TechJobs` };
const receipt = {
  jobId, provider: 'buffer', id: '0123456789abcdef01234567',
  url: `https://www.linkedin.com/feed/update/${urn}`, status: 'published',
};

async function simulate({ channel = 'linkedin', record = receipt, credentials = env,
  lookup = Response.json(post), removal = new Response(null, { status: 204 }) } = {}) {
  const calls = [];
  const result = await withdrawBuffer(channel, record, {
    env: credentials,
    async fetchImpl(url, options) {
      calls.push({ url: String(url), ...options });
      const response = options.method === 'GET' ? lookup : removal;
      if (response instanceof Error) throw response;
      return response;
    },
  });
  return { calls, result };
}

test('withdraws the native LinkedIn post only after an exact identity check', async () => {
  const { result, calls } = await simulate();
  const endpoint = 'https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A7561234567890123456';
  assert.equal(result, 'deleted');
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
    ['GET', `${endpoint}?viewContext=AUTHOR`], ['DELETE', endpoint],
  ]);
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.headers.Authorization, `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`);
    assert.equal(call.headers['Linkedin-Version'], env.LINKEDIN_API_VERSION);
    assert.equal(call.headers['X-Restli-Protocol-Version'], '2.0.0');
    assert.equal(call.url.includes(receipt.id), false);
  }
  assert.equal(calls[1].headers['X-RestLi-Method'], 'DELETE');
});

test('accepts direct ugcPost receipts with a matching native URL', async () => {
  const id = 'urn:li:ugcPost:1234';
  const record = { jobId, id, status: 'reconciled', url: `https://www.linkedin.com/feed/update/${id}/` };
  const { result, calls } = await simulate({ record, lookup: Response.json({
    ...post, id, commentary: '', content: { article: { source: canonical } },
  }) });
  assert.equal(result, 'deleted');
  assert.equal(calls[1].url, 'https://api.linkedin.com/rest/posts/urn%3Ali%3AugcPost%3A1234');
});

test('never deletes a Buffer receipt as a substitute for a live X or LinkedIn post', async () => {
  for (const channel of ['twitter', 'other']) {
    assert.deepEqual(await simulate({ channel }), { result: 'unsupported', calls: [] });
  }
  for (const record of [null, { ...receipt, url: null }, { ...receipt, status: 'scheduled' },
    { ...receipt, acceptedProviderId: 'wrong' }, { ...receipt, id: '../other' },
    { jobId, id: 'urn:li:share:999', url: receipt.url }, { ...receipt, provider: 'other' },
    { ...receipt, jobId: undefined }, { ...receipt, jobId: '../another' },
    ...[`https://www.linkedin.com.invalid/feed/update/${urn}`,
      `https://example.com@www.linkedin.com/feed/update/${urn}`,
      'https://www.linkedin.com/feed/update/urn:li:activity:1234',
      `${receipt.url}?redirect=other`, `${receipt.url}/extra`,
    ].map(url => ({ ...receipt, url }))]) {
    assert.deepEqual(await simulate({ record }), { result: 'blocked', calls: [] });
  }
});

test('requires valid direct organization credentials and the LinkedIn API host', async () => {
  assert.deepEqual(await simulate({ credentials: {} }), { result: 'unsupported', calls: [] });
  for (const overrides of [{ LINKEDIN_API_ORIGIN: 'https://api.linkedin.com.invalid' },
    { LINKEDIN_API_ORIGIN: 'http://api.linkedin.com' }, { LINKEDIN_ORGANIZATION_ID: '0' },
    { LINKEDIN_ACCESS_TOKEN: 'invalid\nvalue' },
    { LINKEDIN_API_VERSION: '202613' }]) {
    assert.deepEqual(await simulate({ credentials: { ...env, ...overrides } }), { result: 'blocked', calls: [] });
  }
});

test('does not delete a mismatched post, a different author or unpublished content', async () => {
  for (const patch of [{ id: 'urn:li:share:456' }, { author: 'urn:li:organization:999' },
    { author: 'urn:li:person:123' }, { lifecycleState: 'DRAFT' },
    { commentary: `${canonical}x` }, { commentary: 'unrelated' },
    { content: { article: { source: 'https://example.com/' } } }]) {
    const { result, calls } = await simulate({ lookup: Response.json({ ...post, ...patch }) });
    assert.equal(result, 'blocked');
    assert.deepEqual(calls.map(call => call.method), ['GET']);
  }
});

test('distinguishes absent posts, access failures and transient errors at either step', async () => {
  for (const step of ['lookup', 'removal']) {
    for (const [status, expected] of [[404, 'absent'], [401, 'blocked'], [403, 'blocked'],
      [409, 'retry'], [429, 'retry'], [503, 'retry'], [302, 'blocked']]) {
      const { calls, result } = await simulate({ [step]: new Response(null, { status }) });
      assert.equal(result, expected);
      assert.equal(calls.length, step === 'lookup' ? 1 : 2);
    }
    assert.equal((await simulate({ [step]: new Error('offline') })).result, 'retry');
  }
  assert.equal((await simulate({ removal: new Response(null, { status: 202 }) })).result, 'blocked');
  const invalid = await simulate({ lookup: new Response('invalid') });
  assert.equal(invalid.result, 'retry');
  assert.equal(invalid.calls.length, 1);
});
