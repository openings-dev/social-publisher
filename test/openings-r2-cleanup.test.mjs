import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { sha256 } from '../src/shared/hash.mjs';
import { runR2Cleanup } from '../src/cli/cleanup-r2.mjs';
import { cleanupCompletedR2Media, planCompletedR2Cleanup } from '../src/modules/publishing/openings-r2-cleanup.mjs';
import { buildOpeningsR2Manifest, updateOpeningsR2Consumer, updateOpeningsR2FileState } from '../src/modules/publishing/openings-r2-manifest.mjs';

const origin = 'https://media.openings.dev';
const now = new Date('2026-12-08T17:00:00.000Z');
const old = '2026-10-01T00:00:00.000Z';
const fresh = '2026-12-07T00:00:00.000Z';
const empty = () => ({ schemaVersion: 1, deleted: {} });
const config = { bucket: 'openings-public-social-media', publicOrigin: origin };
const notFound = () => Object.assign(new Error('missing'), { name: 'NotFound' });

function item(index = 0, role = 'instagram-feed', consumerState = 'completed') {
  const jobId = `gh_${index.toString(16).padStart(24, '0')}`;
  const channel = role === 'social-video' ? 'instagramStory' : role === 'opengraph' ? 'twitter' : 'instagram';
  const file = role === 'social-video'
    ? { fileName: 'social-video.mp4', mediaType: 'video/mp4', width: 1080, height: 1920 }
    : role === 'opengraph'
      ? { fileName: 'opengraph-image.png', mediaType: 'image/png', width: 1200, height: 630 }
      : { fileName: 'instagram-image.jpg', mediaType: 'image/jpeg', width: 1080, height: 1350 };
  const target = { jobId, sourceId: 'repo/jobs#1', contentHash: 'c'.repeat(64) };
  let r2Media = buildOpeningsR2Manifest({ publicOrigin: origin, consumersByRole: { [role]: [channel] },
    mediaOwner: { ...target, requestDigest: 'd'.repeat(64), preparedAt: old,
      files: [{ role, logicalArtifactId: role, sha256: 'a'.repeat(64), byteSize: 100, renderVersion: '7', ...file }] } });
  r2Media = updateOpeningsR2FileState(r2Media, role, 'verified');
  if (consumerState !== 'pending') r2Media = updateOpeningsR2Consumer(r2Media, channel, { state: consumerState, remoteId: 'provider-id', updatedAt: old });
  return { ...target, r2Media, [channel]: { status: 'published', result: { id: 'provider-id' } } };
}
const queue = (items) => ({ schemaVersion: 3, items });
const plan = (items, options = {}) => planCompletedR2Cleanup({ queueState: queue(items), cleanupState: empty(), publicOrigin: origin, now, ...options });

test('retains permanent previews, while selecting confirmed old Instagram images and Stories', () => {
  assert.equal(plan([item(0, 'opengraph'), item(1), item(2, 'social-video')]).files.length, 2);
});

test('retains pending, ambiguous, merely accepted, failed, recent, and mismatched publications', () => {
  for (const state of ['pending', 'ambiguous', 'accepted']) {
    const candidate = item(0, 'instagram-feed', state);
    assert.equal(plan([candidate]).files.length, 0, state);
  }
  for (const status of ['failed', 'retryable', 'publishing', 'pending']) {
    const candidate = item(); candidate.instagram.status = status;
    assert.equal(plan([candidate]).files.length, 0, status);
  }
  const recent = item();
  recent.r2Media = updateOpeningsR2Consumer(recent.r2Media, 'instagram', { state: 'completed', remoteId: 'provider-id', updatedAt: fresh });
  assert.equal(plan([recent]).files.length, 0);
  const mismatch = item(); mismatch.instagram.result.id = 'different';
  assert.equal(plan([mismatch]).files.length, 0);
});

test('protects history and shared references even if another reference is ready', () => {
  const first = item(); const second = structuredClone(first);
  second.r2Media = updateOpeningsR2Consumer(second.r2Media, 'instagram', { state: 'ambiguous', remoteId: null, updatedAt: old });
  assert.equal(plan([first, second]).files.length, 0);
  first.r2MediaHistory = [structuredClone(first.r2Media)];
  assert.equal(plan([first]).files.length, 0);
});

test('bounds deletion to 50 objects and 32 MiB and rejects corrupt manifests', () => {
  const result = plan(Array.from({ length: 60 }, (_, index) => item(index)));
  assert.equal(result.files.length, 50); assert.equal(result.eligibleCount, 60); assert.equal(result.truncated, true);
  assert.equal(plan([item(0), item(1)], { maxBytes: 100 }).files.length, 1);
  assert.throws(() => plan([item()], { maxObjects: 51 }), /cleanup state/u);
  const broken = item(); broken.r2Media.files[0].objectKey = 'another-bucket/file';
  assert.throws(() => plan([broken]), /manifest/u);
});

test('dry run performs no storage calls or checkpoints', async () => {
  const fail = () => { throw new Error('must not execute'); };
  const result = await cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config,
    storage: { head: fail, remove: fail }, checkpoint: fail, now });
  assert.equal(result.summary.selected, 1); assert.equal(result.summary.deleted, 0);
});

test('a full cleanup batch makes at most 100 HEAD and 50 DELETE requests', async () => {
  const items = Array.from({ length: 51 }, (_, index) => item(index));
  const removed = new Set();
  let reads = 0;
  const storage = {
    head: async (key) => {
      reads += 1;
      if (removed.has(key)) throw notFound();
      return { LastModified: new Date(old), ContentLength: 100, ContentType: 'image/jpeg', Metadata: { sha256: 'a'.repeat(64) } };
    },
    remove: async (key) => { assert.equal(removed.has(key), false); removed.add(key); },
  };
  const result = await cleanupCompletedR2Media({ queueState: queue(items), cleanupState: empty(),
    config, storage, now, apply: true, confirmation: plan(items).confirmation });
  assert.equal(reads, 100);
  assert.equal(removed.size, 50);
  assert.equal(result.summary.truncated, true);
});

test('verifies immutable bytes before deletion and confirms absence before checkpointing', async () => {
  const calls = []; let absent = false;
  const storage = {
    head: async () => { calls.push('head'); if (absent) throw notFound(); return { LastModified: new Date(old), ContentLength: 100, ContentType: 'image/jpeg', Metadata: { sha256: 'a'.repeat(64) } }; },
    remove: async () => { calls.push('remove'); absent = true; },
  };
  const result = await cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config, storage, now, apply: true, confirmation: plan([item()]).confirmation,
    checkpoint: async () => { calls.push('checkpoint'); } });
  assert.deepEqual(calls, ['head', 'remove', 'head', 'checkpoint']);
  assert.equal(result.summary.deleted, 1); assert.equal(result.summary.freedBytes, 100);
  assert.equal(plan([item()], { cleanupState: result.state }).files.length, 0);
});

test('reconciles an already absent object without another deletion', async () => {
  const result = await cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config, now, apply: true, confirmation: plan([item()]).confirmation,
    storage: { head: async () => { throw notFound(); }, remove: () => assert.fail('already absent') } });
  assert.equal(result.summary.alreadyAbsent, 1); assert.equal(result.summary.deleted, 0);
});

test('never deletes mismatched objects or checkpoints an unverified deletion', async () => {
  await assert.rejects(cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config, now, apply: true, confirmation: plan([item()]).confirmation,
    storage: { head: async () => ({ ContentLength: 999 }), remove: () => assert.fail('mismatch') } }), /immutable manifest/u);
  await assert.rejects(cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config, now, apply: true, confirmation: plan([item()]).confirmation,
    storage: { head: async () => ({ LastModified: new Date(old), ContentLength: 100, ContentType: 'image/jpeg', Metadata: { sha256: 'a'.repeat(64) } }), remove: async () => {} },
    checkpoint: () => assert.fail('unverified deletion') }), /verify deletion/u);
});

test('CLI defaults to dry run without credentials and saves partial receipts before a later failure', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'openings-cleanup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'queue.json'), JSON.stringify(queue([item(0), item(1)])));
  const dry = await runR2Cleanup({ args: ['--state', directory], env: {}, dependencies: { now }, log: () => {} });
  assert.equal(dry.summary.outcome, 'dry_run'); assert.equal(dry.summary.selected, 2);
  await assert.rejects(runR2Cleanup({ args: ['--state', directory, '--apply'], env: {}, log: () => {} }), /disabled/u);
  const absent = new Set();
  await assert.rejects(runR2Cleanup({ args: ['--state', directory, '--apply'], env: { OPENINGS_R2_ENABLED: 'true', R2_CLEANUP_CONFIRMATION: dry.summary.confirmation }, log: () => {},
    dependencies: { now, config, storage: {
      head: async (key) => { if (absent.has(key)) throw notFound(); if (key.includes('000000000000000000000001')) throw new Error('provider unavailable');
        return { LastModified: new Date(old), ContentLength: 100, ContentType: 'image/jpeg', Metadata: { sha256: 'a'.repeat(64) } }; },
      remove: async (key) => { absent.add(key); },
    } } }), /provider unavailable/u);
  const receipts = JSON.parse(await readFile(join(directory, 'r2-cleanup.json'), 'utf8'));
  assert.equal(Object.keys(receipts.deleted).length, 1);
});

test('a preview binds approval to the exact files without exposing paths or publication IDs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'openings-approval-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const setQueue = items => writeFile(join(directory, 'queue.json'), JSON.stringify(queue(items)));
  await setQueue([item(0), item(1, 'social-video')]);
  const state = ['--state', directory];
  const args = [...state, '--apply'];
  const env = { OPENINGS_R2_ENABLED: 'true' };
  const forbidden = () => assert.fail('no storage request before approval');
  const dependencies = { config, now, storage: { head: forbidden, remove: forbidden } };
  const log = () => {};
  const run = (values = {}) => runR2Cleanup({ args, env: { ...env, ...values }, log, dependencies });
  const dry = await runR2Cleanup({ args: state, env: {}, dependencies, log });
  const { confirmation } = dry.summary;
  assert.match(confirmation, /^CLEANUP_[a-f0-9]{64}$/u);
  assert.equal(dry.summary.selectedBytes, 200);
  assert.equal(dry.summary.images, 1);
  assert.equal(dry.summary.videos, 1);
  assert.doesNotMatch(JSON.stringify(dry.summary), /gh_|openings\/jobs|provider-id/u);
  await assert.rejects(run({ SOCIAL_AUTO_PUBLISH: 'true' }), /confirmation/u);
  await assert.rejects(run({ R2_CLEANUP_CONFIRMATION: 'CLEANUP_' + '0'.repeat(64) }), /confirmation/u);
  const approved = { R2_CLEANUP_CONFIRMATION: confirmation };
  const dispatch = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'openings-dev/social-publisher',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1' };
  for (const override of [{ GITHUB_EVENT_NAME: 'schedule' }, { GITHUB_REF: 'refs/heads/test' },
    { GITHUB_REPOSITORY: 'fork/social-publisher' }, { GITHUB_RUN_ATTEMPT: '2' }]) {
    await assert.rejects(run({ ...approved, ...dispatch, ...override }), /dispatch/u);
  }
  await setQueue([item(0), item(2, 'social-video')]);
  await assert.rejects(run(approved), /confirmation/u);
  await setQueue([]);
  const none = await runR2Cleanup({ args: state, env: {}, dependencies, log });
  assert.equal(none.summary.confirmation, null);
  await assert.rejects(run(approved), /confirmation/u);
  await setQueue([item(0), item(1, 'social-video')]);
  dependencies.storage.head = async () => { throw notFound(); };
  const applied = await run({ ...approved, ...dispatch });
  assert.equal(applied.summary.alreadyAbsent, 2);
  await assert.rejects(run(approved), /confirmation/u);
});

test('rejects misleading temporary filenames and inconclusive object lookups', async () => {
  const candidate = item();
  const manifest = { ...candidate.r2Media };
  delete manifest.manifestDigest;
  const file = manifest.files[0];
  file.fileName = 'opengraph-image.png';
  file.objectKey = file.objectKey.replace('instagram-image.jpg', file.fileName);
  file.url = origin + '/' + file.objectKey;
  candidate.r2Media.manifestDigest = sha256(JSON.stringify(manifest));
  assert.equal(plan([candidate]).files.length, 0);
  for (const head of [async () => undefined, async () => null, async () => {
    throw Object.assign(new Error('check failed'), { name: 'NotFound', $metadata: { httpStatusCode: 403 } });
  }, async () => {
    throw Object.assign(new Error('wrong bucket'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } });
  }]) {
    let calls = 0;
    await assert.rejects(cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(), config, now, apply: true, confirmation: plan([item()]).confirmation,
      storage: { head, remove: () => { calls++; } }, checkpoint: () => { calls++; } }));
    assert.equal(calls, 0);
  }
});

test('retains every skipped delivery even when the channel will never retry', () => {
  for (const status of ['skipped_closed', 'skipped_disabled', 'skipped_before_activation']) {
    const candidate = item(0, 'instagram-feed', 'skipped');
    candidate.instagram.status = status;
    assert.equal(plan([candidate]).eligibleCount, 0);
  }
});

test('requires remote age evidence for the object itself before deletion', async () => {
  for (const LastModified of [undefined, new Date('invalid'), new Date(fresh), new Date(now.getTime() - 7 * 86400000)]) {
    const head = async () => ({ LastModified, ContentLength: 100, ContentType: 'image/jpeg', Metadata: { sha256: 'a'.repeat(64) } });
    let removed = false;
    await assert.rejects(cleanupCompletedR2Media({ queueState: queue([item()]), cleanupState: empty(),
      config, now, apply: true, confirmation: plan([item()]).confirmation,
      storage: { head, remove: () => { removed = true; } } }), /object age/u);
    assert.equal(removed, false);
  }
});
