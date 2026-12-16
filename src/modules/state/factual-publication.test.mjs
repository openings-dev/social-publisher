import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../../shared/hash.mjs';
import { currentMedia, sourceVerifier, verifySource } from '../data/verify-source.mjs';
import { buildOpeningsR2Manifest, updateOpeningsR2FileState } from '../publishing/openings-r2-manifest.mjs';
import { factualDigest, publicField, publicJob } from '../data/public-facts.mjs';
import { processOnePublication } from '../publishing/orchestrator.mjs';
import { enqueueJob } from './queue-operations.mjs';
import { formatSocialPost } from '../render/format-job.mjs';
import { createBridgeHtml } from '../render/html-page.mjs';
import { formatInstagramCaption } from '../render/instagram-caption.mjs';
import { createArtworkModel } from '../render/job-poster-model.mjs';
import { localizedPayload, minimizePushState, createPushState, ingestPushSnapshots } from '../push/push-state.mjs';
import { preparePushSubmission } from '../push/push-orchestrator.mjs';
import { runPush } from '../../cli/push.mjs';

const now = '2026-12-16T12:00:00Z';
const id = 'gh_abcdefabcdefabcdefabcdef';
const sourceId = 'example/jobs#1';
const content = { title: 'Engineer', body: 'Unpublished text with confidential@example.org' };
const issue = { ...content, state: 'open', html_url: 'https://github.com/example/jobs/issues/1', number: 1 };
const contentHash = sha256(JSON.stringify(content));
const job = { id, sourceId, contentHash, issueState: 'open', sourceType: 'github-issue', title: 'Engineer',
  repository: 'example/jobs', createdAt: now, factualVersion: 1,
  sources: [{ sourceId, contentHash }], country: 'Brazil', tags: ['JavaScript'] };
const item = { jobId: id, sourceId, contentHash, indexPolicyVersion: 1 };
const current = { commit: 'a'.repeat(40), dataHash: 'b'.repeat(64), generatedAt: now, jobsById: new Map([[id, job]]) };
const setup = () => ({
  queueState: enqueueJob({ schemaVersion: 3, items: [] }, { job, snapshot: current, discoveredAt: now, enabledChannels: ['bluesky', 'mastodon'] }),
  publicationsState: { schemaVersion: 3, jobs: {} }, now, currentSnapshot: current,
  publishBridge: async () => ({}), publishBluesky: async () => ({}), publishMastodon: async () => ({}),
});

test('legacy prose, contacts and pay are omitted from all generated surfaces', () => {
  const input = { ...job, excerpt: content.body, description: content.body, author: { name: 'Private' },
    companyName: 'contact@example.org', community: { name: 'WhatsApp' }, region: 'US$77k',
    salary: { currency: 'USD', min: 91000, period: 'year' }, tags: [...job.tags, '+55 11 99999-2222'] };
  const post = formatSocialPost(input);
  const surfaces = [
    publicJob(input), createBridgeHtml(input, { imageHash: contentHash }), post,
    formatInstagramCaption(input, { ...post, salaryLine: 'USD' }), createArtworkModel(input), localizedPayload(input),
  ];
  for (const surface of surfaces) {
    assert.doesNotMatch(JSON.stringify(surface), /Unpublished|example\.org|99999|WhatsApp|[Uu][Ss]\$|salary|USD|91,?000|Private/u);
    assert.match(JSON.stringify(surface), /Engineer/u);
  }
  for (const text of ['R$ 12.000', 'example@example.org', '15k', 'USD50', 'https://example.org', '+55 11 9191-9191', '１２３４５６７８', '€400', '10 mil']) {
    assert.equal(publicField(text), null);
    assert.throws(() => formatSocialPost({ ...job, title: text }), /requires review/u);
  }
});

test('cards never present community location as the location of the job', () => {
  assert.equal(createArtworkModel(job).place, '');
  const located = publicJob({ ...job, jobLocation: { country: 'Portugal', city: 'Porto', workModel: 'hybrid' } });
  assert.deepEqual(publicJob(located), located);
  assert.equal(createArtworkModel(located).place, 'Portugal · Porto');
  assert.equal(createArtworkModel(located).mode, 'Hybrid');
  assert.doesNotMatch(formatSocialPost(located).text, /Brazil/u);
});

test('publication rechecks latest main plus exact raw revisions for every source', async () => {
  const requests = [];
  const verify = (currentJob, source = issue) => verifySource(item, {
    job, fetchImpl: async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, 'error');
      return Response.json(url.includes('/contents/') ? { items: { [id]: currentJob } } : source);
    },
  });
  assert.equal(await verify(job), 'active');
  assert.equal(await verify(job, { ...issue, html_url: 'https://github.com/Example/Jobs/issues/1' }), 'active');
  assert.match(requests[0], /jobs\/ab\.json\?ref=main$/u);
  assert.equal(requests[1], 'https://api.github.com/repos/example/jobs/issues/1');
  for (const override of [{ factualVersion: undefined }, { publicationHold: true }, { issueState: 'closed' },
    { title: 'Changed' }, { contentHash: sha256('changed') }, { sourceId: 'example/jobs#2' }, { sources: [] },
    { sources: [...job.sources, { sourceId: 'example/jobs#2', contentHash }] }]) {
    assert.equal(await verify({ ...job, ...override }), 'held');
  }
  for (const override of [{ body: 'changed' }, { title: 'edited' }, { state: 'closed' }, { body: '' }, { number: 3 }, { pull_request: {} }]) {
    assert.equal(await verify(job, { ...issue, ...override }), 'held');
  }
  assert.equal(await verifySource({ ...item, indexPolicyVersion: undefined }), 'held');
  assert.equal(await verifySource(item, { fetchImpl: async () => { throw Error('DNS'); } }), 'unavailable');
});

test('a low GitHub budget defers publication without accessing other hosts', async () => {
  let calls = 0;
  const verify = sourceVerifier(undefined, async () => {
    calls++;
    return Response.json({ items: { [id]: job } }, { headers: { 'x-ratelimit-remaining': '9' } });
  });
  assert.equal(await verify(item, job), 'unavailable');
  assert.equal(await verify(item, job), 'unavailable');
  assert.equal(calls, 1);
});

test('a change after one provider stops the next channel without losing the receipt', async () => {
  let sent = false;
  const result = await processOnePublication({ ...setup(),
    checkSource: async () => sent ? 'held' : 'active',
    publishBluesky: async () => { sent = true; return { id: 'kept' }; },
    publishMastodon: async () => { assert.fail('stale'); },
  });
  assert.equal(result.outcome, 'source_review_required');
  assert.equal(result.queueState.items[0].bluesky.result.id, 'kept');
  assert.equal(result.queueState.items[0].mastodon.attempts, 0);
  assert.equal(result.queueState.items[0].mastodon.status, 'failed');
  const deferred = await processOnePublication({ ...setup(), checkSource: async () => 'unavailable' });
  assert.equal(deferred.outcome, 'source_unavailable');
  assert.equal(deferred.queueState.items[0].bridge.status, 'pending');
});

test('push keeps only an identity and refuses a revision changed between prepare and deliver', async () => {
  const base = { ...current, generatedAt: '2026-12-16T11:00:00Z', jobsById: new Map(), commit: 'b'.repeat(40) };
  const state = createPushState(base, { activatedAt: now, audienceVersion: 'v1', dailyCap: 1, maxAgeHours: 48 });
  state.enabled = true;
  const ready = preparePushSubmission(ingestPushSnapshots(state, [base, current]), current, { now }).state;
  ready.intents[0].payload.contents = { en: content.body };
  assert.deepEqual(Object.keys(minimizePushState(ready).intents[0].payload), ['data']);
  let saved;
  const result = await runPush({ mode: 'deliver', stateDirectory: 'mock', log: () => {}, now, dependencies: {
    loadStateFile: async () => ready, resolveGitCommit: async () => current.commit, loadSnapshot: async () => current,
    checkSource: async () => 'held', sendOneSignalPush: async () => assert.fail('stale'), saveStateFile: async (_, next) => { saved = next; },
  } });
  assert.equal(result.outcome, 'source_review_required');
  assert.equal(saved.intents[0].result.code, 'source_review_required');
  assert.doesNotMatch(JSON.stringify(saved), /Unpublished/);
});

test('only verified R2 URLs for the exact indexed version can be reused by a retry or Story', () => {
  const file = { role: 'social-video', fileName: 'social-video.mp4', logicalArtifactId: 'social-video',
    sha256: 'e'.repeat(64), byteSize: 2048, mediaType: 'video/mp4', width: 1080, height: 1920, renderVersion: '8' };
  const pending = buildOpeningsR2Manifest({
    mediaOwner: { ...item, requestDigest: '2'.repeat(64), preparedAt: '2026-12-16T12:00:00.000Z', files: [file] },
    publicOrigin: 'https://media.openings.dev', consumersByRole: { 'social-video': ['instagramStory'] },
  });
  const result = { status: 'hosted', socialVideoUrl: pending.files[0].url, factualDigest: factualDigest(job) };
  const entry = { ...item, bridge: { status: 'published', result }, r2Media: updateOpeningsR2FileState(pending, 'social-video', 'verified') };
  assert.equal(currentMedia(entry, { ...job, freshness: { age: 2 } }), true);
  assert.equal(currentMedia(entry, { ...job, title: 'Edited' }), false);
  assert.equal(currentMedia({ ...entry, r2Media: pending }, job), false);
  assert.equal(currentMedia({ ...entry, r2Media: undefined }, job), false);
  assert.equal(currentMedia({ ...entry, bridge: { result: { ...result, instagramImageUrl: 'unexpected' } } }, job), false);
});
