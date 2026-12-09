import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { THREADS_API_URL } from '../config/constants.mjs';
import { loadStateFile } from '../modules/state/load-state.mjs';
import { validateQueueState, validatePublicationsState, migrateQueueState, migratePublicationsState } from '../modules/state/state-model.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = () => { throw new Error('Threads history audit blocked'); };
const eligible = item => ['failed', 'retryable'].includes(item.threads.status)
  && ['threads_reconciliation', 'threads_authentication', 'threads_publication'].includes(item.threads.lastError?.code);

export async function auditThreadsHistory({ queueState, publicationsState, env = process.env,
  now = new Date().toISOString(), fetchImpl = globalThis.fetch, maxPages = 25 }) {
  const targets = queueState.items.filter(eligible);
  if (!targets.length) return { outcome: 'no_targets', decisions: [] };
  if (!env.THREADS_ACCESS_TOKEN?.trim() || (env.THREADS_API_URL && env.THREADS_API_URL !== THREADS_API_URL)
    || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 25) fail();
  const until = Math.floor(Date.parse(now) / 1000);
  const since = Math.floor(Math.min(...targets.map(item => Date.parse(item.createdAt))) / 1000) - 86400;
  if (!Number.isSafeInteger(since) || since < 1688540400 || !Number.isSafeInteger(until) || since >= until) fail();
  async function get(url) {
    try {
      const response = await fetchImpl(url, { method: 'GET', redirect: 'error',
        headers: { Authorization: `Bearer ${env.THREADS_ACCESS_TOKEN}` }, signal: AbortSignal.timeout(20_000) });
      if (!response.ok) fail();
      return await response.json();
    } catch { fail(); }
  }
  async function scan() {
    const identityUrl = new URL(`${THREADS_API_URL}/me`);
    identityUrl.searchParams.set('fields', 'id,username');
    const identity = await get(identityUrl);
    if (!/^\d+$/u.test(identity?.id ?? '') || identity.username !== 'openingshq') fail();
    const posts = new Map(), cursors = new Set();
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const url = new URL(`${THREADS_API_URL}/me/threads`);
      for (const [key, value] of Object.entries({ fields: 'id,text,permalink,timestamp,owner,username,link_attachment_url',
        limit: '50', since: String(since), until: String(until), ...(after ? { after } : {}) })) url.searchParams.set(key, value);
      const payload = await get(url);
      if (!Array.isArray(payload?.data) || payload.data.length > 50) fail();
      for (const raw of payload.data) {
        if (!/^\d+$/u.test(raw?.id ?? '') || typeof raw.text !== 'string' || raw.username !== identity.username
          || typeof raw.timestamp !== 'string' || !Number.isFinite(Date.parse(raw.timestamp))
          || Date.parse(raw.timestamp) / 1000 < since || Date.parse(raw.timestamp) / 1000 > until
          || (raw.owner != null && raw.owner.id !== identity.id)
          || (raw.link_attachment_url != null && typeof raw.link_attachment_url !== 'string')) fail();
        let permalink;
        try { permalink = new URL(raw.permalink); } catch { fail(); }
        if (permalink.protocol !== 'https:' || !['www.threads.com','threads.com','www.threads.net','threads.net'].includes(permalink.hostname)
          || permalink.username || permalink.password || permalink.port || permalink.search || permalink.hash
          || !/^\/@openingshq\/post\/[A-Za-z0-9_-]+\/?$/u.test(permalink.pathname)) fail();
        const post = { id: raw.id, text: raw.text, url: permalink.toString(), timestamp: raw.timestamp,
          attachment: raw.link_attachment_url ?? null };
        if (posts.has(post.id) && digest(posts.get(post.id)) !== digest(post)) fail();
        posts.set(post.id, post);
      }
      const paging = payload.paging;
      if (paging != null && (typeof paging !== 'object' || Array.isArray(paging)
        || (paging.next !== undefined && typeof paging.next !== 'string'))) fail();
      if (!paging?.next) {
        const ordered = [...posts.values()].sort((a,b) => a.id.localeCompare(b.id));
        return { accountId: identity.id, posts: ordered, pages: page + 1, digest: digest(ordered) };
      }
      const cursor = paging.cursors?.after;
      if (typeof cursor !== 'string' || !/^[A-Za-z0-9._~=-]{1,1024}$/u.test(cursor) || cursors.has(cursor)) fail();
      cursors.add(cursor); after = cursor;
    }
    fail();
  }
  const first = await scan(), second = await scan();
  if (first.accountId !== second.accountId || first.digest !== second.digest) fail();
  const decisions = targets.map(item => {
    const canonicalUrl = `https://openings.dev/jobs/${item.jobId}`;
    const matches = second.posts.filter(post => post.text.split(/\r?\n/u).some(line => line.trim() === canonicalUrl)
      || post.attachment === canonicalUrl);
    const publication = publicationsState.jobs[item.jobId];
    const accepted = [item.threads.result?.id, item.threads.result?.acceptedProviderId, publication?.threads?.id,
      publication?.threads?.acceptedProviderId, ...[item.r2Media,...(item.r2MediaHistory ?? [])].filter(Boolean)
        .flatMap(manifest => manifest.files.flatMap(file => file.consumers.filter(c => c.channel === 'threads').map(c => c.remoteId)))].filter(Boolean);
    return { jobId: item.jobId, canonicalUrl, previous: item.threads,
      action: accepted.some(id => !matches.some(post => post.id === id)) ? 'conflict' : matches.length ? 'published' : 'absent',
      receipts: matches.map(({ id, url, timestamp }) => ({ id, url, timestamp })) };
  });
  return { schemaVersion: 1, outcome: 'audited', checkedAt: now, since, until, account: 'openingshq',
    queueDigest: digest(queueState), publicationsDigest: digest(publicationsState), historyDigest: second.digest,
    pages: second.pages, posts: second.posts.length, decisions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const queueState = await loadStateFile(resolve('state/queue.json'), validateQueueState, migrateQueueState);
    const publicationsState = await loadStateFile(resolve('state/publications.json'), validatePublicationsState, migratePublicationsState);
    console.log(JSON.stringify(await auditThreadsHistory({ queueState, publicationsState })));
  } catch { console.error('Threads history audit blocked'); process.exitCode = 1; }
}
