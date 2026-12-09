import assert from 'node:assert/strict';
import test from 'node:test';
const implementation = await import('../src/cli/audit-threads-history.mjs').catch(() => ({}));
const canonicalUrl = 'https://openings.dev/jobs/gh_e89ac86ac916c54d8013da27';
const target = { jobId: 'gh_e89ac86ac916c54d8013da27', createdAt: '2026-10-21T22:12:52Z',
  threads: { status: 'failed', attempts: 3, lastError: { code: 'threads_reconciliation' }, result: null } };
const post = { id: '18100001', text: `Job\n${canonicalUrl}`, permalink: 'https://www.threads.com/@openingshq/post/abc',
  timestamp: '2026-11-01T12:00:00+0000', username: 'openingshq' };
const env = { THREADS_ACCESS_TOKEN: 'private-value' }, now = '2026-12-09T15:30:00.000Z';
function api(passes, identity = { id: '123', username: 'openingshq' }) {
  let pass = -1, page = 0;
  const calls = [];
  return { calls, fetchImpl: async (url, options) => {
    url = new URL(url); calls.push({ url, options });
    if (url.pathname.endsWith('/me')) { pass++; page = 0; return Response.json(identity); }
    const result = passes[pass][page++];
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json(result);
  } };
}
const audit = (fixture, item = target) => {
  assert.equal(typeof implementation.auditThreadsHistory, 'function');
  return implementation.auditThreadsHistory({ queueState: { items: [item] }, publicationsState: { jobs: {} },
    env, now, fetchImpl: fixture.fetchImpl });
};
test('complete stable history proves absence using GET, fixed dates and official origin', async () => {
  const pages = [{ data: [], paging: { next: 'https://untrusted.test', cursors: { after: 'second' } } }, { data: [] }];
  const fixture = api([pages, pages]);
  const report = await audit(fixture);
  assert.equal(report.decisions[0].action, 'absent'); assert.equal(report.pages, 2);
  for (const { url, options } of fixture.calls) {
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
    assert.equal(url.origin, 'https://graph.threads.net'); assert.ok(!url.searchParams.has('access_token'));
    if (url.pathname.endsWith('/threads')) {
      assert.equal(url.searchParams.get('since'), String(Math.floor(Date.parse(target.createdAt) / 1000) - 86400));
      assert.equal(url.searchParams.get('until'), String(Math.floor(Date.parse(now) / 1000)));
    }
  }
  assert.doesNotMatch(JSON.stringify(report), /private-value|untrusted/);
});
test('canonical receipts are reported, including duplicates, without altering queue state', async () => {
  const before = JSON.stringify(target), posts = [post, { ...post, id: '18100002' }];
  const report = await audit(api([[{ data: posts }], [{ data: posts }]]));
  assert.equal(report.decisions[0].action, 'published'); assert.equal(report.decisions[0].receipts.length, 2);
  assert.equal(JSON.stringify(target), before);
});
test('accepted identifiers prevent an absent decision', async () => {
  const report = await audit(api([[{ data: [] }], [{ data: [] }]]), { ...target, threads: { ...target.threads, result: { id: '18100001' } } });
  assert.equal(report.decisions[0].action, 'conflict');
});
test('unstable, cyclic, malformed or truncated scans cannot prove absence', async () => {
  const next = { data: [], paging: { next: 'next', cursors: { after: 'repeat' } } };
  for (const passes of [ [[{ data: [] }], [{ data: [post] }]], [[next, next]], [[{ data: [ { ...post, timestamp: null } ] }]],
    [[{ data: [], paging: { next: 'next' } }]] ]) await assert.rejects(audit(api(passes)));
});
test('wrong account, origin, authentication and unsafe receipts fail closed', async () => {
  await assert.rejects(audit(api([], { id: '123', username: 'someoneelse' })));
  await assert.rejects(audit(api([[Response.json({ error: { code: 190, message: 'private-value' } }, { status: 401 })]])), error => !String(error).includes('private-value'));
  await assert.rejects(audit(api([[{ data: [{ ...post, permalink: 'https://evil.test/post' }] }]])));
  await assert.rejects(implementation.auditThreadsHistory({ queueState: { items: [target] }, publicationsState: { jobs: {} },
    env: { ...env, THREADS_API_URL: 'https://evil.test' }, now, fetchImpl: () => assert.fail('no credential transmission') }));
});
