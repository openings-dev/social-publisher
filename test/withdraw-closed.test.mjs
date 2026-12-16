import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inspectThreads, reviewClosed, selectClosed } from '../src/cli/withdraw-closed.mjs';
import { postReference } from '../src/modules/publishing/withdraw-registry.mjs';
import { sha256 } from '../src/shared/hash.mjs';

const repository = 'Example/Board';
const sourceId = repository + '#1';
const jobId = 'gh_' + sha256(JSON.stringify({ source: 'github-issue', repository, number: 1 })).slice(0, 24);
const active = 'gh_' + 'a'.repeat(24);
const records = {
  threads: { id: '42', url: 'https://threads.com/@openingshq/post/abc' },
  mastodon: { id: '43', url: 'https://mastodon.social/@openingshq/43' },
  bluesky: { uri: 'at://did:plc:' + 'a'.repeat(24) + '/app.bsky.feed.post/aaaaaaaaaaaaa',
    cid: 'bafy' + 'a'.repeat(55), url: 'https://bsky.app/profile/openingshq.bsky.social/post/aaaaaaaaaaaaa' },
  instagram: { id: '10', url: 'https://instagram.com/reel/abc/' },
  twitter: { id: '11', url: 'https://x.com/OpeningsDev/status/11' },
  linkedin: { id: '12', url: 'https://linkedin.com/feed/update/urn:li:share:12' },
};
const ref = channel => postReference({ channel, receipt: { jobId, ...records[channel] } });
const selection = '3:' + ['threads', 'mastodon', 'bluesky'].map(ref).join(',');
const issue = { number: 1, state: 'closed', html_url: 'https://github.com/' + repository + '/issues/1',
  repository_url: 'https://api.github.com/repos/' + repository };
const read = async path => {
  if (path === repository + '/issues/1') return issue;
  if (path === 'openings-dev/social-publisher/branches/main') return { commit: { sha: 'abc' } };
  if (path === 'openings-dev/data-pipeline/branches/main') return { commit: { sha: 'def' } };
  throw new Error('Unexpected read');
};
function fixture() {
  const posts = Object.fromEntries(Object.entries(records).map(([key, p]) => [key, { ...p, status: 'published' }]));
  return {
    publisherHead: 'abc', catalogHead: 'def',
    state: {
      intake: { schemaVersion: 3, removedJobs: [] },
      queue: { schemaVersion: 3, items: [{ jobId, sourceId }] },
      publications: { schemaVersion: 3, jobs: { [jobId]: posts } },
    },
    current: {
      jobs: { ids: [active] }, aliases: { ids: { [active]: active } }, holds: new Set(),
      manifest: { totals: { openOpportunities: 1, communities: 1 } },
      status: { totals: { errors: 0 }, items: [{ repository, state: 'healthy' }] },
      catalog: { repositories: [{ repository }] },
      shards: new Map([['board', { items: [{ id: jobId, repository, sourceId,
        issueState: 'closed', contentHash: 'a'.repeat(64) }] }]]),
    },
    visibility: { version: 1, active: { [active]: 'now' }, aliases: {}, gone: [sha256(jobId)] },
  };
}

test('requires the precise count and unique, known opaque references on supported channels only', () => {
  const first = ref('threads');
  for (const invalid of ['', '1:' + jobId, first, '01:' + first, '2:' + first, '1:' + first + ',',
    '1:' + 'b'.repeat(24), '2:' + first + ',' + first, '41:' + first, '1:' + first + '\n',
    '1:' + ref('instagram'), '1:' + ref('twitter'), '1:' + ref('linkedin')]) {
    assert.throws(() => selectClosed(invalid, fixture()));
  }
  assert.equal(selectClosed('1:' + first, fixture()).posts.length, 1);
});

test('requires a single exact, closed, healthy source and a matching withdrawal hash', () => {
  for (const mutate of [
    x => x.current.status.totals.errors++,
    x => x.current.catalog.repositories.pop(),
    x => x.current.holds.add(jobId),
    x => x.current.holds.add(sourceId.toLowerCase()),
    x => { x.current.aliases.ids[sourceId] = active; },
    x => { x.visibility.aliases[jobId] = active; },
    x => { x.visibility.active[jobId] = 'now'; },
    x => { x.visibility.gone.length = 0; },
    x => x.current.shards.clear(),
    x => { x.current.shards.get('board').items[0].publicationHold = true; },
    x => { x.current.shards.get('board').items[0].issueState = 'open'; },
    x => { x.current.shards.get('board').items[0].id = active; },
    x => { x.current.shards.get('board').items[0].sourceId += '2'; },
    x => { x.current.shards.set('duplicate', x.current.shards.get('board')); },
    x => { x.state.queue.items[0].sourceId += '3'; },
    x => { x.state.publications.jobs[jobId].threads.url = 'https://threads.com/@wrong/post/abc'; },
    x => { x.state.publications.jobs[jobId].threads.uri = 'ambiguous'; },
  ]) {
    const data = fixture();
    mutate(data);
    assert.throws(() => selectClosed(selection, data));
  }
});

test('preview performs no writes and its digest binds every approved native receipt and revision', async () => {
  const inventory = fixture();
  const calls = [];
  const handlers = new Map(['threads', 'bluesky', 'mastodon'].map(name => [name, async c => {
    calls.push(c);
    return c === 'threads' ? 'absent' : 'deleted';
  }]));
  const options = { selection, inventory, handlers, read };
  const preview = await reviewClosed(options);
  assert.match(preview.confirmation, /^WITHDRAW_[a-f0-9]{64}$/u);
  assert.equal(preview.jobs, 1);
  assert.equal(preview.receipts, 3);
  assert.doesNotMatch(JSON.stringify(preview), /gh_|https:|Example|@openingshq/u);
  const confirmed = { ...options, apply: true, confirmation: preview.confirmation };
  await assert.rejects(reviewClosed({ ...options, apply: true }));
  await assert.rejects(reviewClosed({ ...confirmed, selection: '1:' + ref('threads') }));
  for (const mutate of [
    x => { x.state.publications.jobs[jobId].bluesky.cid += 'b'; },
    x => { x.state.publications.jobs[jobId].threads.url += 'b'; },
    x => { x.current.shards.get('board').items[0].contentHash = 'c'.repeat(64); },
    x => { x.catalogHead = 'changed'; },
    x => { x.publisherHead = 'changed'; },
  ]) {
    const changed = fixture();
    mutate(changed);
    await assert.rejects(reviewClosed({ ...confirmed, inventory: changed }));
  }
  assert.deepEqual(calls, []);
  const result = await reviewClosed(confirmed);
  assert.deepEqual(calls.sort(), ['bluesky', 'mastodon', 'threads']);
  assert.equal(result.totals.threads.absent, 1);
  assert.equal(result.pending, 0);
  assert.deepEqual(inventory, fixture());
});

test('a reopened, redirected or missing issue blocks the selection, including a change after preflight', async () => {
  const inventory = fixture();
  const confirmation = selectClosed(selection, inventory).confirmation;
  let sends = 0;
  const handlers = new Map(['threads', 'bluesky', 'mastodon'].map(name => [name, async () => { sends++; return 'deleted'; }]));
  for (const patch of [{ state: 'open' }, { number: 2 }, { pull_request: {} }, { repository_url: 'other' },
    { html_url: 'other' }, null]) {
    let checked = 0;
    await assert.rejects(reviewClosed({ selection, inventory, handlers, confirmation, apply: true, read: async path => {
      if (path.includes('/issues/') && checked++ > 0) {
        if (patch === null) throw new Error('unavailable');
        return { ...issue, ...patch };
      }
      return read(path);
    } }));
    assert.equal(checked, 2);
  }
  assert.equal(sends, 0);
});

test('selected Threads checks stop at the write boundary and report only safe categories', async () => {
  const { posts } = selectClosed(selection, fixture());
  const identity = { id: '900', username: 'openingshq' };
  const media = { id: '42', username: identity.username, owner: { id: identity.id },
    text: 'https://openings.dev/jobs/' + jobId, permalink: records.threads.url };
  for (const [response, reason] of [
    [Response.json(media), 'verified'],
    [Response.json({ ...media, owner: {} }), 'media_identity'],
    [Response.json({ ...media, text: 'private' }), 'job_link'],
    [Response.json({ error: { code: 100, error_subcode: 33, message: 'private' } }, {status: 400}), 'media_400_100_33'],
  ]) {
    const calls = [];
    const result = await inspectThreads(posts, { THREADS_ACCESS_TOKEN: 'private' }, async (url, options) => {
      calls.push(options.method);
      return url.includes('/me?') ? Response.json(identity) : response;
    });
    assert.deepEqual(calls, ['GET', 'GET']);
    assert.deepEqual(result, { [reason]: 1 });
  }
});

test('manual workflow keeps source checks credential-free and cannot be used by a schedule or rerun', () => {
  const workflow = readFileSync(new URL('../.github/workflows/withdraw-closed.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /schedule:|push:|repository_dispatch:|workflow_run:|contents: write|INSTAGRAM|TWITTER|LINKEDIN/u);
  assert.match(workflow, /github.ref == 'refs\/heads\/main' && github.run_attempt == '1'/u);
  const [preview, apply] = workflow.split('if: inputs.confirmation != \'\'');
  assert.doesNotMatch(preview, /secrets\./u);
  assert.match(preview, /--preview/u);
  assert.match(apply, /--apply/u);
});
