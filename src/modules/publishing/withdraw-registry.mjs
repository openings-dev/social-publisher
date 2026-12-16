import { SOCIAL_CHANNELS } from '../../config/constants.mjs';
import { buildCanonicalJobUrl, isValidJobId } from '../../shared/job-id.mjs';
import { sha256 } from '../../shared/hash.mjs';

export const channels = [...SOCIAL_CHANNELS, 'instagramStory'];
const ensure = (ok) => { if (!ok) throw new Error('Incomplete or inconsistent inventory. No action taken.'); };

export function receipts(item, entry) {
  const result = new Map();
  const add = (name, value) => {
    if (!['published', 'reconciled'].includes(value?.status)) return;
    const key = name === 'bluesky' ? value.uri : value.id;
    ensure(typeof key === 'string' && /^[\w.:/-]{1,256}$/u.test(key));
    ensure((value.jobId == null || value.jobId === item.jobId)
      && (value.canonicalUrl == null || value.canonicalUrl === buildCanonicalJobUrl(item.jobId)));
    const identity = name + ':' + key;
    const prior = result.get(identity)?.receipt;
    if (!prior?.url || value.url) {
      result.set(identity, { channel: name, receipt: { ...value, jobId: item.jobId } });
    }
  };
  for (const name of channels) {
    if (item[name]?.status === 'published') add(name, item[name].result);
    add(name, entry?.[name]);
  }
  const migration = entry?.metaMigration;
  for (const revision of [...(migration?.history ?? []), migration]) {
    for (const name of ['instagram', 'threads']) {
      const media = revision?.[name];
      if (media?.cleanup === 'retained') add(name, media.previous);
      add(name, media?.replacement);
    }
  }
  return result;
}

// Never print a provider's arbitrary URL, caption or query parameters in a lookup.
const paths = {
  instagram: /^https:\/\/(?:www\.)?instagram\.com\/(?:openingshq\/)?(?:p|reels?)\/[\w-]{1,128}\/?$/u,
  instagramStory: /^https:\/\/(?:www\.)?instagram\.com\/stories\/openingshq\/[1-9]\d{0,19}\/?$/u,
  threads: /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@openingshq\/post\/[\w-]{1,128}\/?$/u,
  mastodon: /^https:\/\/mastodon\.social\/@openingshq\/[1-9]\d{0,19}\/?$/u,
  bluesky: /^https:\/\/bsky\.app\/profile\/openingshq\.bsky\.social\/post\/[a-z2-7]{13}\/?$/u,
  linkedin: /^https:\/\/(?:www\.)?linkedin\.com\/feed\/update\/urn:li:(?:share|ugcPost):[1-9]\d{0,19}\/?$/u,
  twitter: /^https:\/\/(?:www\.)?(?:twitter|x)\.com\/(?:OpeningsDev|openingshq)\/status\/[1-9]\d{0,19}\/?$/iu,
};

function permalink(url, channel) {
  const link = typeof url === 'string' && url.split(/[?#]/u)[0];
  if (!link || !paths[channel].test(link)) return null;
  return link.replace(/\/$/u, '').replace('https://www.', 'https://')
    .replace('https://threads.net/', 'https://threads.com/')
    .replace('https://twitter.com/', 'https://x.com/');
}

export function postReference({ channel, receipt }) {
  return sha256(JSON.stringify([receipt.jobId, channel, receipt.uri || receipt.id])).slice(0, 24);
}

// Build once per run from the two checkpointed stores, including unfinished jobs.
// Do not create another public copy of the associations or allow shared ownership.
export function buildPostRegistry({ queue, publications }) {
  const entries = new Map();
  const bySource = new Map();
  const byIdentity = new Map();
  const byReference = new Map();
  const byUrl = new Map();
  for (const item of queue.items) {
    const { jobId, sourceId } = item;
    ensure(isValidJobId(jobId) && typeof sourceId === 'string'
      && /^[\w.-]+\/[\w.-]+#[1-9]\d*$/u.test(sourceId) && !entries.has(jobId));
    const source = sourceId.toLowerCase();
    ensure(!bySource.has(source));
    const posts = receipts(item, publications.jobs[jobId]);
    entries.set(jobId, { item, posts });
    bySource.set(source, jobId);
    for (const [identity, post] of posts) {
      const ref = postReference(post);
      const url = permalink(post.receipt.url, post.channel);
      ensure(!byIdentity.has(identity) && !byReference.has(ref) && (!url || !byUrl.has(url)));
      byIdentity.set(identity, post);
      byReference.set(ref, post);
      if (url) byUrl.set(url, post);
    }
  }
  ensure(Object.keys(publications.jobs).every(id => entries.has(id)));
  return { entries, bySource, byIdentity, byReference, byUrl };
}

export function localPostInfo(post) {
  const { channel, receipt } = post;
  return { ref: postReference(post), jobId: receipt.jobId, channel,
    providerId: receipt.uri || receipt.id, url: permalink(receipt.url, channel) };
}

// Reverse lookups are strictly local and never grant permission to remove anything.
export function lookup(registry, aliases, query) {
  const ref = registry.byReference.get(query) || registry.byIdentity.get(query);
  if (ref) return [localPostInfo(ref)];
  for (const name of channels) {
    const url = permalink(query, name);
    if (url) {
      const match = registry.byUrl.get(url);
      return match ? [localPostInfo(match)] : [];
    }
  }

  const key = query.toLowerCase().replace(/^https:\/\/openings\.dev\/jobs\/(gh_[a-f0-9]{24})\/?$/u, '$1')
    .replace(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/u, '$1#$2');
  const links = new Map(Object.entries(aliases.ids).map(([source, id]) => [source.toLowerCase(), id]));
  const canonical = links.get(key) || key;
  const jobs = new Set();
  function add(k) {
    const id = registry.bySource.get(k) || k;
    if (registry.entries.has(id)) jobs.add(id);
  }
  add(key);
  add(canonical);
  for (const [k, id] of links) if (id === canonical) add(k);
  return [...jobs].flatMap(id => [...registry.entries.get(id).posts.values()].map(localPostInfo));
}
