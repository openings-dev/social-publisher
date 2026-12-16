import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SOCIAL_CHANNELS, STATE_SCHEMA_VERSION } from '../config/constants.mjs';
import { isValidJobId } from '../shared/job-id.mjs';

const channels = [...SOCIAL_CHANNELS, 'instagramStory'];
const sourceKey = (s) => s.toLowerCase();
const ensure = (ok) => { if (!ok) throw new Error('Incomplete or inconsistent inventory. No action taken.'); };

export function receipts(item, entry) {
  const result = new Map();
  const add = (name, value) => {
    if (!['published', 'reconciled'].includes(value?.status)) return;
    const key = name === 'bluesky' ? value.uri : value.id;
    ensure(typeof key === 'string' && key.length > 0);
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

// This is an aggregate, read-only report. Absence is not proof of withdrawal.
export function audit({ intake, queue, publications, manifest, jobs, aliases, status, catalog }) {
  ensure([intake, queue, publications].every(s => s.schemaVersion === STATE_SCHEMA_VERSION));
  ensure(Array.isArray(queue.items) && Array.isArray(intake.removedJobs) && Array.isArray(jobs.ids));
  const active = new Set(jobs.ids);
  ensure(active.size > 0 && active.size === jobs.ids.length && active.size === manifest.totals.openOpportunities);
  ensure(jobs.ids.every(isValidJobId) && intake.removedJobs.every(isValidJobId));
  ensure(status.totals.errors === 0 && status.items.length === manifest.totals.repositories);
  const monitored = new Set(status.items.map(x => sourceKey(x.repository)));
  const alias = new Map(Object.entries(aliases.ids).map(([k, v]) => [sourceKey(k), v]));
  const live = (id) => active.has(id) || active.has(alias.get(sourceKey(id)));
  const removed = new Set(intake.removedJobs);
  const excluded = new Set(catalog.repositories.flatMap(r =>
    (r.excludedIssues ?? []).map(i => sourceKey(r.repository + '#' + i.number))));
  const ids = new Set(queue.items.map(q => q.jobId));
  ensure(ids.size === queue.items.length && Object.keys(publications.jobs).every(id => ids.has(id)));
  const result = {
    removedHistory: removed.size, activeAgain: [...removed].filter(live).length,
    activeAgainWithReceipts: 0, absentWithReceipts: 0, outsideCurrentCatalog: 0,
    explicitlyExcludedWithReceipts: 0, historicalReceipts: 0,
    byChannel: Object.fromEntries(channels.map(c => [c, 0])),
  };
  const owners = new Map();
  for (const item of queue.items) {
    ensure(isValidJobId(item.jobId) && typeof item.sourceId === 'string');
    const posts = receipts(item, publications.jobs[item.jobId]);
    for (const key of posts.keys()) {
      ensure(!owners.has(key) || owners.get(key) === item.jobId);
      owners.set(key, item.jobId);
    }
    if (!posts.size) continue;
    const source = sourceKey(item.sourceId);
    if (live(item.jobId) || live(source)) {
      if (removed.has(item.jobId)) result.activeAgainWithReceipts++;
      continue;
    }
    if (!removed.has(item.jobId) && !excluded.has(source)) continue;
    result.absentWithReceipts++;
    if (!monitored.has(source.split('#')[0])) result.outsideCurrentCatalog++;
    if (excluded.has(source)) result.explicitlyExcludedWithReceipts++;
    result.historicalReceipts += posts.size;
    for (const { channel: name } of posts.values()) result.byChannel[name]++;
  }
  return result;
}

async function report() {
  const data = resolve('dependencies/data-pipeline');
  const api = resolve(data, 'snapshots/opportunities/api');
  const read = async (dir, file) => JSON.parse(await readFile(resolve(dir, file + '.json'), 'utf8'));
  const [intake, queue, publications, manifest, jobs, aliases, status, catalog] = await Promise.all([
    read('state', 'intake'), read('state', 'queue'), read('state', 'publications'),
    read(api, 'manifest'), read(api, 'job-ids'), read(api, 'aliases'), read(api, 'status'),
    read(data, 'src/modules/catalog/repositories'),
  ]);
  const summary = audit({ intake, queue, publications, manifest, jobs, aliases, status, catalog });
  console.log('Read-only inventory. Counts are historical receipts, not confirmed live posts.');
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  report().catch(() => {
    console.error('Inventory unavailable or inconsistent. No external actions performed.');
    process.exitCode = 1;
  });
}
