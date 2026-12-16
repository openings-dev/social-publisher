import { sha256 } from '../../shared/hash.mjs';
import { validateOpeningsR2Manifest } from './openings-r2-manifest.mjs';
import { planOpeningsR2Cleanup } from './openings-r2-retention.mjs';

const WEEK_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_OBJECTS = 50;
const MAX_BYTES = 32 * 1024 * 1024;
const TEMPORARY_FILES = new Map([['instagram-feed', 'instagram-image.jpg'], ['social-video', 'social-video.mp4']]);

function invalid() { throw new Error('Invalid Openings R2 cleanup state'); }
function plain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function timestamp(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }

export function validateR2CleanupState(value) {
  if (!plain(value) || value.schemaVersion !== 1 || !plain(value.deleted)) invalid();
  for (const [key, receipt] of Object.entries(value.deleted)) {
    if (!/^openings\/jobs\/gh_[a-f0-9]{24}\/[a-f0-9]{64}\/[a-f0-9]{64}\/(instagram-image\.jpg|social-video\.mp4)$/u.test(key)
      || !plain(receipt) || !/^[a-f0-9]{64}$/u.test(receipt.sha256)
      || !Number.isSafeInteger(receipt.byteSize) || receipt.byteSize < 1
      || !timestamp(receipt.deletedAt) || !['deleted', 'already_absent'].includes(receipt.outcome)) invalid();
  }
  return value;
}

function consumerCompleted(consumer, item, deadline) {
  if (!timestamp(consumer.updatedAt) || Date.parse(consumer.updatedAt) >= deadline) return false;
  const stage = item[consumer.channel];
  return consumer.state === 'completed' && stage?.status === 'published'
    && typeof consumer.remoteId === 'string' && consumer.remoteId.length > 0
    && consumer.remoteId === stage.result?.id;
}

export function planCompletedR2Cleanup({ queueState, cleanupState, publicOrigin, now = new Date(),
  maxObjects = MAX_OBJECTS, maxBytes = MAX_BYTES }) {
  validateR2CleanupState(cleanupState);
  if (queueState?.schemaVersion !== 3 || !Array.isArray(queueState.items)
    || !(now instanceof Date) || !Number.isFinite(now.getTime())
    || !Number.isSafeInteger(maxObjects) || maxObjects < 1 || maxObjects > MAX_OBJECTS
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES
    || publicOrigin !== 'https://media.openings.dev') invalid();
  const deadline = now.getTime() - WEEK_MS;
  const references = new Map();
  for (const item of queueState.items) {
    if (item.r2MediaHistory !== undefined && !Array.isArray(item.r2MediaHistory)) invalid();
    for (const [index, manifest] of [item.r2Media, ...(item.r2MediaHistory ?? [])].entries()) {
      if (manifest === undefined) continue;
      validateOpeningsR2Manifest(manifest, index === 0 ? item : manifest);
      for (const file of manifest.files) {
        const existing = references.get(file.objectKey);
        if (existing && (existing.file.sha256 !== file.sha256 || existing.file.byteSize !== file.byteSize)) invalid();
        const safe = index === 0 && manifest.publicOrigin === publicOrigin
          && TEMPORARY_FILES.get(file.role) === file.fileName && file.uploadState === 'verified'
          && Date.parse(manifest.createdAt) < deadline
          && file.consumers.length > 0
          && file.consumers.every((consumer) => consumerCompleted(consumer, item, deadline));
        references.set(file.objectKey, { file, safe: safe && (existing?.safe ?? true) });
      }
    }
  }
  const files = [...references.values()].filter(({ file, safe }) => safe && !Object.hasOwn(cleanupState.deleted, file.objectKey))
    .map(({ file }) => file).sort((a, b) => a.objectKey.localeCompare(b.objectKey));
  const plan = planOpeningsR2Cleanup({ files }, { maxObjects, maxBytes });
  const byKey = new Map(files.map((file) => [file.objectKey, file]));
  const selected = plan.objectKeys.map((key) => byKey.get(key));
  // Bind approval to the actual immutable objects and consumer receipts, never just a count.
  const confirmation = selected.length
    ? 'CLEANUP_' + sha256(JSON.stringify(['temporary-media-v1', publicOrigin, selected])) : null;
  return { ...plan, files: selected, eligibleCount: files.length, confirmation };
}

async function checkedHead(storage, key) {
  try {
    const head = await storage.head(key);
    if (!plain(head)) throw new Error('R2 cleanup received an inconclusive lookup');
    return head;
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode;
    if ((status === 404 || status === undefined) && ['NotFound', 'NoSuchKey'].includes(error?.name)) return null;
    throw error;
  }
}

export async function cleanupCompletedR2Media({ queueState, cleanupState, config, storage,
  checkpoint = async () => {}, now = new Date(), apply = false, confirmation }) {
  const plan = planCompletedR2Cleanup({ queueState, cleanupState, publicOrigin: config.publicOrigin, now });
  const summary = { outcome: apply ? 'completed' : 'dry_run', eligible: plan.eligibleCount,
    selected: plan.files.length, selectedBytes: plan.totalBytes,
    images: plan.files.filter(file => file.role === 'instagram-feed').length,
    videos: plan.files.filter(file => file.role === 'social-video').length,
    confirmation: apply ? null : plan.confirmation,
    deleted: 0, alreadyAbsent: 0, freedBytes: 0, truncated: plan.truncated };
  if (!apply) return { state: cleanupState, summary, plan };
  if (!plan.confirmation || confirmation !== plan.confirmation) {
    throw new Error('R2 cleanup requires confirmation of the current preview');
  }
  if (config.bucket !== 'openings-public-social-media' || !storage
    || !['head', 'remove'].every((key) => typeof storage[key] === 'function')) invalid();
  let state = structuredClone(cleanupState);
  for (const file of plan.files) {
    const head = await checkedHead(storage, file.objectKey);
    if (head) {
      if (head.ContentLength !== file.byteSize || head.ContentType !== file.mediaType
        || head.Metadata?.sha256 !== file.sha256) throw new Error('R2 cleanup object does not match its immutable manifest');
      if (!(head.LastModified instanceof Date) || !Number.isFinite(head.LastModified.getTime())
        || head.LastModified.getTime() >= now.getTime() - WEEK_MS) {
        throw new Error('R2 cleanup could not verify object age');
      }
      await storage.remove(file.objectKey);
      if (await checkedHead(storage, file.objectKey)) throw new Error('R2 cleanup could not verify deletion');
      summary.deleted += 1;
      summary.freedBytes += file.byteSize;
    } else summary.alreadyAbsent += 1;
    state.deleted[file.objectKey] = { sha256: file.sha256, byteSize: file.byteSize,
      deletedAt: now.toISOString(), outcome: head ? 'deleted' : 'already_absent' };
    validateR2CleanupState(state);
    await checkpoint(state);
  }
  return { state, summary, plan };
}
