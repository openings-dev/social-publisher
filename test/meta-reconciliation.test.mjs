import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile, mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PREVIEW_SAMPLES } from '../src/modules/preview/sample-jobs.mjs';
import { enqueueJob } from '../src/modules/state/queue-operations.mjs';
import { buildOpeningsR2Manifest, validateOpeningsR2Manifest } from '../src/modules/publishing/openings-r2-manifest.mjs';
import { runReconciliation } from '../src/cli/reconcile-instagram.mjs';

const implementation = await import('../src/modules/publishing/instagram-reconciliation.mjs').catch(() => ({}));
const now = '2026-12-09T14:00:00.000Z';
const env = { INSTAGRAM_ACCESS_TOKEN: 'private-value', INSTAGRAM_USER_ID: '123', META_GRAPH_VERSION: 'v23.0' };
const job = PREVIEW_SAMPLES[0].job;
const canonicalUrl = `https://openings.dev/jobs/${job.id}`;
const receipt = { id: '10001', caption: `A job\n${canonicalUrl}\n#OpeningsJobs`, permalink: 'https://www.instagram.com/p/verified/' };

function api(passes, { targetIdentity = { id: '123', username: 'openingshq' },
  ownerIdentity = { ...targetIdentity, user_id: '123' } } = {}) {
  const calls = [];
  let pass = -1, page = 0;
  return { calls, fetchImpl: async (url, options) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, options });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    if (parsed.pathname === '/v23.0/me') { pass++; page = 0; return Response.json(ownerIdentity); }
    if (parsed.pathname === '/v23.0/123') { pass++; page = 0; return Response.json(targetIdentity); }
    const response = passes[pass][page++];
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  } };
}

function queue() {
  const snapshot = { commit: 'a'.repeat(40), dataHash: 'b'.repeat(64), generatedAt: now };
  const state = enqueueJob({ schemaVersion: 3, items: [] }, { job, snapshot, discoveredAt: now, enabledChannels: ['instagram'] });
  const item = state.items[0];
  item.bridge = { ...item.bridge, status: 'published', attempts: 1, updatedAt: now, result: { canonicalUrl } };
  item.instagram = { ...item.instagram, status: 'failed', attempts: 1, updatedAt: now,
    lastError: { code: 'instagram_image_ambiguous', at: now }, result: { publicationKind: 'image', canonicalUrl } };
  return state;
}

function history(media = []) { return { complete: true, stable: true, media, digest: 'c'.repeat(64), pages: 1 }; }
function plan(overrides = {}) {
  assert.equal(typeof implementation.reconcileInstagramHolds, 'function');
  return implementation.reconcileInstagramHolds({ queueState: queue(), publicationsState: { schemaVersion: 3, jobs: {} },
    openJobIds: new Set([job.id]), history: history(), now, sourceDataHash: 'd'.repeat(64), ...overrides });
}

test('complete matching scans use only GET and ignore terminal after cursors', async () => {
  assert.equal(typeof implementation.collectInstagramHistory, 'function');
  const fixture = api([[{ data: [receipt], paging: { cursors: { after: 'last' } } }], [{ data: [receipt], paging: { cursors: { after: 'last' } } }]]);
  const result = await implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl });
  assert.equal(result.complete, true); assert.equal(result.stable, true);
  assert.equal(result.media.length, 1); assert.equal(fixture.calls.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /private-value/);
});

test('pagination rebuilds the official endpoint and never follows provider next URLs', async () => {
  assert.equal(typeof implementation.collectInstagramHistory, 'function');
  const pages = [{ data: [], paging: { next: 'https://untrusted.test/?access_token=private-value', cursors: { after: 'page2' } } }, { data: [receipt] }];
  const fixture = api([pages, pages]);
  const result = await implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl });
  assert.equal(result.media.length, 1);
  assert.ok(fixture.calls.every(x => x.url.origin === 'https://graph.instagram.com' && !x.url.searchParams.has('access_token')));
});

test('truncated, cyclic, malformed, or changing history cannot prove absence', async () => {
  assert.equal(typeof implementation.collectInstagramHistory, 'function');
  const continued = { data: [], paging: { next: 'https://graph.instagram.com/next', cursors: { after: 'again' } } };
  for (const [passes, maxPages] of [
    [[[continued]], 1], [[[continued, continued]], 3], [[[{ invalid: [] }]], 2],
    [[[{ data: [] }], [{ data: [receipt] }]], 2],
    [[[{ data: [], paging: { next: 'next' } }]], 2],
  ]) {
    const fixture = api(passes);
    await assert.rejects(implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl, maxPages }));
  }
});

test('configuration and provider errors do not disclose tokens or provider messages', async () => {
  assert.equal(typeof implementation.collectInstagramHistory, 'function');
  await assert.rejects(implementation.collectInstagramHistory({ env: { ...env, INSTAGRAM_API_ORIGIN: 'https://untrusted.test' },
    fetchImpl: () => assert.fail('must not transmit credentials') }));
  const fixture = api([[Response.json({ error: { message: 'private-value private-account', code: 190 } }, { status: 401 })]]);
  await assert.rejects(implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl }), error => {
    assert.doesNotMatch(String(error) + JSON.stringify(error), /private-value|private-account/); return true;
  });
});

test('one exact existing receipt restores the stage and completed ledger without posting', () => {
  const result = plan({ history: history([receipt]) });
  assert.equal(result.queueState.items[0].instagram.status, 'published');
  assert.equal(result.queueState.items[0].instagram.result.id, receipt.id);
  assert.equal(result.queueState.items[0].instagram.attempts, 1);
  assert.equal(result.publicationsState.jobs[job.id].status, 'completed');
  assert.equal(result.report.counts.restored, 1);
});

test('multiple verified receipts are retained without reposting or deleting any media', () => {
  const result = plan({ history: history([receipt, { ...receipt, id: '10002', permalink: 'https://www.instagram.com/p/other/' }]) });
  assert.equal(result.queueState.items[0].instagram.status, 'published');
  assert.equal(result.report.decisions[0].receipts.length, 2);
});

test('lookalike URLs cannot restore a receipt; an absent open job returns to the normal queue', () => {
  const before = queue();
  const result = plan({ queueState: before, history: history([{ ...receipt, caption: canonicalUrl + '/apply' }]) });
  const changed = result.queueState.items[0];
  assert.equal(changed.instagram.status, 'pending'); assert.equal(changed.instagram.attempts, 0);
  assert.equal(changed.instagram.lastReset.reason, 'verified_history_absent');
  assert.equal(before.items[0].instagram.status, 'failed');
  for (const stage of ['bluesky','twitter','threads','linkedin','mastodon','bridge']) assert.deepEqual(changed[stage], before.items[0][stage]);
});

test('an absent closed job is closed without losing its existing receipts', () => {
  const before = queue();
  const result = plan({ queueState: before, openJobIds: new Set() });
  assert.equal(result.queueState.items[0].instagram.status, 'skipped_closed');
  assert.deepEqual(result.queueState.items[0].bridge, before.items[0].bridge);
  assert.equal(result.report.counts.closed, 1);
});

test('an accepted identifier missing from history or invalid intent remains held', () => {
  for (const change of [item => { item.instagram.result.id = 'accepted-id'; }, item => { item.instagram.result.canonicalUrl = 'https://untrusted.test'; }]) {
    const q = queue(); change(q.items[0]);
    const result = plan({ queueState: q });
    assert.equal(result.queueState.items[0].instagram.status, 'failed');
    assert.equal(result.report.counts.unresolved, 1);
  }
});

test('unverified history is rejected and repeating an applied plan makes no changes', () => {
  assert.throws(() => plan({ history: { ...history(), complete: false } }));
  assert.throws(() => plan({ history: { ...history(), stable: false } }));
  const first = plan({ history: history([receipt]) });
  const second = plan({ queueState: first.queueState, publicationsState: first.publicationsState, history: history([receipt]) });
  assert.deepEqual(first.queueState, second.queueState); assert.deepEqual(first.publicationsState, second.publicationsState);
  assert.equal(second.report.counts.total, 0);
});

test('the plan digest binds source, provider history, and exact state before application', () => {
  const original = plan();
  assert.match(original.report.planDigest, /^[a-f0-9]{64}$/);
  assert.equal(original.report.planDigest, plan({ now: '2026-12-09T15:00:00.000Z' }).report.planDigest);
  assert.notEqual(original.report.planDigest, plan({ sourceDataHash: 'e'.repeat(64) }).report.planDigest);
});

test('maintenance workflow has no publishing or deletion step and requires explicit apply confirmation', async () => {
  const path = new URL('../.github/workflows/reconcile-instagram.yml', import.meta.url);
  const workflow = await readFile(path, 'utf8').catch(() => '');
  assert.match(workflow, /social-publisher-publication/);
  assert.match(workflow, /RECONCILE_HELD_INSTAGRAM/);
  assert.match(workflow, /expected_plan_digest/);
  assert.doesNotMatch(workflow, /media_publish|cleanup:r2|npm run publish|schedule:/);
});

test('malformed numeric media IDs cannot be treated as complete valid history', async () => {
  const fixture = api([[{ data: [{ ...receipt, id: 123 }] }], [{ data: [{ ...receipt, id: 123 }] }]]);
  await assert.rejects(implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl }));
});

test('R2 consumers reflect restored, closed, or requeued outcomes with valid manifest digests', () => {
  for (const outcome of ['restored','closed','requeued']) {
    const q = queue(), item = q.items[0];
    item.r2Media = buildOpeningsR2Manifest({ publicOrigin: 'https://media.openings.dev',
      mediaOwner: { jobId: item.jobId, sourceId: item.sourceId, contentHash: item.contentHash,
        requestDigest: 'f'.repeat(64), preparedAt: now, files: [{ role: 'instagram-feed', fileName: 'instagram-image.jpg',
          logicalArtifactId: 'instagram-feed', sha256: 'a'.repeat(64), byteSize: 200, mediaType: 'image/jpeg',
          width: 1080, height: 1350, renderVersion: '7' }] }, consumersByRole: { 'instagram-feed': ['instagram'] } });
    const result = plan({ queueState: q, history: history(outcome === 'restored' ? [receipt] : []),
      openJobIds: new Set(outcome === 'closed' ? [] : [job.id]) });
    const changed = result.queueState.items[0];
    validateOpeningsR2Manifest(changed.r2Media, changed);
    const consumer = changed.r2Media.files[0].consumers[0];
    assert.equal(consumer.state, { restored: 'completed', closed: 'skipped', requeued: 'pending' }[outcome]);
    assert.equal(consumer.remoteId, outcome === 'restored' ? receipt.id : null);
  }
});

async function cliFixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(),'instagram-reconciliation-'));
  t.after(() => rm(directory,{ recursive: true, force: true }));
  const stateDirectory = join(directory,'state');
  await mkdir(stateDirectory);
  await writeFile(join(stateDirectory,'queue.json'),JSON.stringify(queue())+'\n');
  await writeFile(join(stateDirectory,'publications.json'),JSON.stringify({ schemaVersion: 3, jobs: {} })+'\n');
  return { stateDirectory, outputPath: join(directory,'preview.json'), dataRepositoryPath: directory, now,
    dependencies: { resolveGitCommit: async () => 'a'.repeat(40),
      loadSnapshot: async () => ({ dataHash: 'd'.repeat(64), generatedAt: now, jobsById: new Map([[job.id,job]]) }),
      collectHistory: async () => history([receipt]), ...extra } };
}

test('preview leaves tracked state byte-identical; a changed apply digest prevents every write', async t => {
  const options = await cliFixture(t);
  const before = await readFile(join(options.stateDirectory,'queue.json'),'utf8');
  await runReconciliation(options);
  assert.equal(await readFile(join(options.stateDirectory,'queue.json'),'utf8'),before);
  await assert.rejects(runReconciliation({ ...options, apply: true, confirmation: 'RECONCILE_HELD_INSTAGRAM', expectedPlanDigest: '0'.repeat(64) }));
  assert.equal(await readFile(join(options.stateDirectory,'queue.json'),'utf8'),before);
});

test('exact reviewed evidence is applied together with its receipt report and is idempotent', async t => {
  const options = await cliFixture(t);
  const preview = await runReconciliation(options);
  const applied = await runReconciliation({ ...options, apply: true, confirmation: 'RECONCILE_HELD_INSTAGRAM', expectedPlanDigest: preview.planDigest });
  assert.equal(applied.outcome,'applied');
  const q = JSON.parse(await readFile(join(options.stateDirectory,'queue.json'),'utf8'));
  const p = JSON.parse(await readFile(join(options.stateDirectory,'publications.json'),'utf8'));
  const ledger = JSON.parse(await readFile(join(options.stateDirectory,'instagram-reconciliation.json'),'utf8'));
  assert.equal(q.items[0].instagram.result.id,receipt.id);
  assert.equal(p.jobs[job.id].status,'completed');
  assert.equal(ledger.planDigest,preview.planDigest);
  assert.equal((await runReconciliation(options)).outcome,'already_reconciled');
});

test('empty or stale source snapshots cannot close held jobs', async t => {
  for (const snapshot of [
    { dataHash: 'd'.repeat(64), generatedAt: now, jobsById: new Map() },
    { dataHash: 'd'.repeat(64), generatedAt: '2026-12-01T00:00:00Z', jobsById: new Map([[job.id,job]]) },
  ]) {
    const options = await cliFixture(t,{ loadSnapshot: async () => snapshot });
    await assert.rejects(runReconciliation(options));
  }
});

test('preview output cannot overwrite the queue or publication ledger', async t => {
  const options = await cliFixture(t);
  await assert.rejects(runReconciliation({ ...options, outputPath: join(options.stateDirectory,'queue.json') }));
});

test('an Instagram receipt already in the publication ledger prevents an absent-history requeue', () => {
  const publicationsState = { schemaVersion: 3, jobs: { [job.id]: { status: 'completed',
    twitter: null, linkedin: null, instagram: { id: 'known-existing', url: 'https://www.instagram.com/p/known/' } } } };
  const result = plan({ publicationsState });
  assert.equal(result.queueState.items[0].instagram.status,'failed');
  assert.equal(result.report.counts.unresolved,1);
  assert.deepEqual(result.publicationsState,publicationsState);
});

test('restoring Instagram preserves unrelated ledger receipts even when the queue has no copies', () => {
  const previous = { status: 'completed', completedAt: now, instagram: null,
    twitter: { id: 'prior-x', url: 'https://x.com/openings/status/1' },
    linkedin: { id: 'prior-linkedin', url: 'https://www.linkedin.com/feed/update/prior/' },
    instagramStory: { id: 'prior-story', operationKey: 'prior' }, customHistory: ['preserved'] };
  const result = plan({ publicationsState: { schemaVersion: 3, jobs: { [job.id]: previous } }, history: history([receipt]) });
  const updated = result.publicationsState.jobs[job.id];
  for(const key of Object.keys(previous).filter(x=>x!=='instagram')) assert.deepEqual(updated[key],previous[key]);
  assert.equal(updated.instagram.id,receipt.id);
});

test('preview output is rejected for every file inside the tracked state directory', async t => {
  for(const name of ['intake.json','editorial.json','r2-cleanup.json','nested/another.json']) {
    const options = await cliFixture(t);
    await assert.rejects(runReconciliation({ ...options, outputPath: join(options.stateDirectory,name) }));
  }
});

test('the authenticated professional user_id is checked independently of the app-scoped id', async () => {
  const fixture = api([[{ data: [] }],[{ data: [] }]], { targetIdentity: { id: '456', username: 'openingshq' } });
  const result = await implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl });
  assert.equal(result.complete,true);
  assert.equal(fixture.calls.filter(x=>x.url.pathname==='/v23.0/me').length,2);
});

test('a successful target lookup cannot authorize a different authenticated account', async () => {
  const fixture = api([[{ data: [] }],[{ data: [] }]], { ownerIdentity: { id: '456', user_id: '456', username: 'another-account' } });
  await assert.rejects(implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl }), error => error.code === 'account_mismatch');
  assert.ok(fixture.calls.every(x=>!x.url.pathname.endsWith('/media')));
});

test('a missing professional user_id cannot be replaced by an app-scoped id that happens to match', async () => {
  const fixture = api([[{ data: [] }],[{ data: [] }]], { ownerIdentity: { id: '123', username: 'openingshq' } });
  await assert.rejects(implementation.collectInstagramHistory({ env, fetchImpl: fixture.fetchImpl }));
});
