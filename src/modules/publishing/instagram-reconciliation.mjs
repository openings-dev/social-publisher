import { createHash } from 'node:crypto';
import { INSTAGRAM_API_ORIGIN, SOCIAL_CHANNELS } from '../../config/constants.mjs';
import { validateQueueState, validatePublicationsState, assertNoSensitiveKeys } from '../state/state-model.mjs';
import { isCompletedPublicationQueueItem } from '../state/queue-operations.mjs';
import { updateOpeningsR2Consumer } from './openings-r2-manifest.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/u;
const cursorPattern = /^[A-Za-z0-9._~=-]{1,1024}$/u;
const mediaIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;

function blocked(code) {
  const error = new Error(`Instagram reconciliation blocked: ${code}`);
  error.code = code;
  return error;
}

function configuration(env) {
  let origin;
  try { origin = new URL(env.INSTAGRAM_API_ORIGIN || INSTAGRAM_API_ORIGIN); } catch { throw blocked('configuration'); }
  if (origin.origin !== INSTAGRAM_API_ORIGIN || origin.pathname !== '/' || origin.search || origin.hash
    || origin.username || origin.password || !/^v\d+\.\d+$/u.test(env.META_GRAPH_VERSION ?? '')
    || !/^\d+$/u.test(env.INSTAGRAM_USER_ID ?? '') || typeof env.INSTAGRAM_ACCESS_TOKEN !== 'string'
    || !env.INSTAGRAM_ACCESS_TOKEN.trim()) throw blocked('configuration');
  return { base: `${origin.origin}/${env.META_GRAPH_VERSION}/${env.INSTAGRAM_USER_ID}`,
    identity: `${origin.origin}/${env.META_GRAPH_VERSION}/me`, userId: env.INSTAGRAM_USER_ID,
    headers: { Authorization: `Bearer ${env.INSTAGRAM_ACCESS_TOKEN}` } };
}

async function get(url, config, fetchImpl) {
  let response, payload;
  try {
    response = await fetchImpl(url, { method: 'GET', redirect: 'error', headers: config.headers, signal: AbortSignal.timeout(20_000) });
    payload = await response.json();
  } catch { throw blocked('history_unavailable'); }
  if (!response.ok) throw blocked(response.status === 401 || [102,190].includes(payload?.error?.code)
    ? 'authentication' : 'provider_error');
  return payload;
}

function normalizedMedia(media) {
  if (!media || typeof media !== 'object' || typeof media.id !== 'string' || !mediaIdPattern.test(media.id)
    || (media.caption != null && typeof media.caption !== 'string')
    || (media.permalink != null && typeof media.permalink !== 'string')
    || (media.timestamp != null && typeof media.timestamp !== 'string')) throw blocked('invalid_history');
  return { id: media.id, caption: media.caption ?? '', permalink: media.permalink ?? null, timestamp: media.timestamp ?? null };
}

function continuation(paging) {
  if (paging == null) return null;
  if (typeof paging !== 'object' || Array.isArray(paging)
    || (paging.next !== undefined && typeof paging.next !== 'string')
    || (paging.cursors !== undefined && (!paging.cursors || typeof paging.cursors !== 'object' || Array.isArray(paging.cursors)))) {
    throw blocked('invalid_paging');
  }
  if (!paging.next) return null;
  const cursor = paging.cursors?.after;
  if (typeof cursor !== 'string' || !cursorPattern.test(cursor)) throw blocked('invalid_paging');
  return cursor;
}

async function scan(config, fetchImpl, maxPages) {
  // Instagram Login separates app-scoped `id` from professional-account `user_id`.
  // https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started
  const identityUrl = new URL(config.identity);
  identityUrl.searchParams.set('fields', 'user_id,username');
  const payload = await get(identityUrl, config, fetchImpl);
  const identity = Array.isArray(payload?.data) && payload.data.length === 1 ? payload.data[0] : payload;
  if (identity?.user_id !== config.userId || typeof identity.username !== 'string'
    || !/^[A-Za-z0-9._]{1,30}$/u.test(identity.username)) throw blocked('account_mismatch');
  const media = new Map(), cursors = new Set();
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${config.base}/media`);
    url.searchParams.set('fields', 'id,caption,permalink,timestamp');
    url.searchParams.set('limit', '50');
    if (after !== null) url.searchParams.set('after', after);
    const payload = await get(url, config, fetchImpl);
    if (!Array.isArray(payload?.data) || payload.data.length > 50) throw blocked('invalid_history');
    for (const raw of payload.data) {
      const item = normalizedMedia(raw);
      if (media.has(item.id) && digest(media.get(item.id)) !== digest(item)) throw blocked('history_changed');
      media.set(item.id, item);
    }
    const next = continuation(payload.paging);
    if (next === null) {
      const ordered = [...media.values()].sort((a,b) => a.id.localeCompare(b.id));
      return { media: ordered, digest: digest(ordered), pages: page + 1 };
    }
    if (cursors.has(next)) throw blocked('paging_loop');
    cursors.add(next); after = next;
  }
  throw blocked('history_incomplete');
}

export async function collectInstagramHistory({ env = process.env, fetchImpl = globalThis.fetch, maxPages = 25 } = {}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 25) throw blocked('page_limit');
  const config = configuration(env);
  const first = await scan(config, fetchImpl, maxPages);
  const second = await scan(config, fetchImpl, maxPages);
  if (first.digest !== second.digest) throw blocked('history_changed');
  return { ...second, complete: true, stable: true };
}

export function heldInstagramItems(queueState) {
  return queueState.items.filter(item => item.instagram.status === 'failed'
    && item.instagram.lastError?.code === 'instagram_image_ambiguous');
}

function receipt(media) {
  if (typeof media.id !== 'string' || !mediaIdPattern.test(media.id)) return null;
  let url;
  try { url = new URL(media.permalink); } catch { return null; }
  return url.protocol === 'https:' && ['instagram.com','www.instagram.com'].includes(url.hostname)
    && !url.username && !url.password && !url.port && !url.search && !url.hash
    && /^\/(?:p|reel|tv)\/[A-Za-z0-9_-]+\/?$/u.test(url.pathname)
    ? { id: media.id, url: url.toString() } : null;
}

function acceptedIds(item, publication) {
  const manifests = [item.r2Media,...(item.r2MediaHistory ?? [])].filter(Boolean);
  return [item.instagram.result?.id, item.instagram.result?.acceptedProviderId,
    publication?.instagram?.id, publication?.instagram?.acceptedProviderId,
    ...manifests.flatMap(manifest => manifest.files.flatMap(file => file.consumers
      .filter(c => c.channel === 'instagram').map(c => c.remoteId)))]
    .filter(value => typeof value === 'string' && value.length > 0);
}

export function reconcileInstagramHolds({ queueState, publicationsState, openJobIds, history, now, sourceDataHash }) {
  validateQueueState(queueState); validatePublicationsState(publicationsState);
  if (!(openJobIds instanceof Set) || !Number.isFinite(Date.parse(now)) || !hashPattern.test(sourceDataHash)
    || history?.complete !== true || history.stable !== true || !Array.isArray(history.media)
    || !hashPattern.test(history.digest)) throw blocked('unverified_evidence');
  const targets = heldInstagramItems(queueState);
  if (targets.length > 500) throw blocked('target_limit');
  const counts = { total: targets.length, restored: 0, requeued: 0, closed: 0, unresolved: 0 };
  const decisions = [];
  const targetIds = new Set(targets.map(item => item.jobId));
  const items = queueState.items.map(item => {
    if (!targetIds.has(item.jobId)) return item;
    const canonicalUrl = `https://openings.dev/jobs/${item.jobId}`;
    const row = { jobId: item.jobId, sourceId: item.sourceId, action: 'unresolved', reason: null,
      previous: { status: item.instagram.status, attempts: item.instagram.attempts, error: item.instagram.lastError?.code }, receipts: [] };
    decisions.push(row);
    if (item.instagram.result?.publicationKind !== 'image' || item.instagram.result.canonicalUrl !== canonicalUrl) {
      counts.unresolved++; row.reason = 'invalid_intent'; return item;
    }
    const matches = history.media.filter(media => typeof media.caption === 'string' && media.caption.split(/\r?\n/u).includes(canonicalUrl));
    const receipts = matches.map(receipt);
    const accepted = acceptedIds(item, publicationsState.jobs[item.jobId]);
    if (receipts.some(value => value === null) || accepted.some(id => !receipts.some(value => value?.id === id))) {
      counts.unresolved++; row.reason = 'receipt_conflict'; return item;
    }
    row.receipts = receipts;
    const open = openJobIds.has(item.jobId);
    row.action = receipts.length ? 'restored' : open ? 'requeued' : 'closed';
    counts[row.action]++;
    let instagram;
    if (receipts.length) instagram = { ...item.instagram, status: 'published', updatedAt: now, lastError: null,
      result: { ...item.instagram.result, status: 'reconciled', ...receipts[0] } };
    else if (open) instagram = { ...item.instagram, status: 'pending', attempts: 0, updatedAt: now, lastError: null,
      lastReset: { at: now, reason: 'verified_history_absent' } };
    else instagram = { ...item.instagram, status: 'skipped_closed', updatedAt: now, lastError: null };
    const updated = { ...item, instagram };
    if (!open && !receipts.length && item.instagramStory.status === 'pending'
      && item.instagramStory.attempts === 0 && item.instagramStory.result === null) {
      updated.instagramStory = { ...item.instagramStory, status: 'skipped_closed', updatedAt: now, lastError: null };
    }
    if (item.r2Media?.files.some(file => file.consumers.some(c => c.channel === 'instagram'))) {
      if (open && !receipts.length) {
        const unsigned = { ...item.r2Media, files: item.r2Media.files.map(file => ({ ...file,
          consumers: file.consumers.map(consumer => consumer.channel === 'instagram'
            ? { channel: 'instagram', state: 'pending', remoteId: null, updatedAt: null } : consumer) })) };
        delete unsigned.manifestDigest;
        updated.r2Media = { ...unsigned, manifestDigest: digest(unsigned) };
      } else updated.r2Media = updateOpeningsR2Consumer(item.r2Media, 'instagram', {
        state: receipts.length ? 'completed' : 'skipped', remoteId: receipts[0]?.id ?? null, updatedAt: now,
      });
    }
    return updated;
  });
  const nextQueue = validateQueueState({ ...queueState, items });
  const jobs = { ...publicationsState.jobs };
  for (const item of items) {
    if (!targetIds.has(item.jobId) || !isCompletedPublicationQueueItem(item)) continue;
    const previous = jobs[item.jobId];
    jobs[item.jobId] = previous
      ? { ...previous, status: 'completed', completedAt: previous.completedAt ?? now, instagram: item.instagram.result }
      : { status: 'completed', contentHash: item.contentHash, dataCommit: item.dataCommit, dataHash: item.dataHash,
        completedAt: now, ...Object.fromEntries([...SOCIAL_CHANNELS,'instagramStory'].map(stage => [stage,item[stage].result])) };
  }
  const nextPublications = validatePublicationsState({ ...publicationsState, jobs });
  const report = { schemaVersion: 1, checkedAt: now, sourceDataHash, historyDigest: history.digest,
    historyPages: history.pages, mediaCount: history.media.length, counts, decisions,
    planDigest: digest({ queue: digest(queueState), publications: digest(publicationsState), sourceDataHash,
      historyDigest: history.digest, decisions }) };
  assertNoSensitiveKeys(report);
  return { queueState: nextQueue, publicationsState: nextPublications, report };
}
