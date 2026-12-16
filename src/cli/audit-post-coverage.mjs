import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { STATE_SCHEMA_VERSION } from '../config/constants.mjs';
import { isValidJobId } from '../shared/job-id.mjs';
import { buildPostRegistry, channels, lookup, localPostInfo } from '../modules/publishing/withdraw-registry.mjs';
import { reviewInventory, writeReview } from '../modules/publishing/withdraw-review.mjs';
export { receipts } from '../modules/publishing/withdraw-registry.mjs';

const sourceKey = (s) => s.toLowerCase();
const ensure = (ok) => { if (!ok) throw new Error('Incomplete or inconsistent inventory. No action taken.'); };

// This is an aggregate, read-only report. Absence is not proof of withdrawal.
export function audit({ intake, queue, publications, manifest, jobs, aliases, status, catalog }, registry = buildPostRegistry({ queue, publications })) {
  ensure([intake, queue, publications].every(s => s.schemaVersion === STATE_SCHEMA_VERSION));
  ensure(Array.isArray(queue.items) && Array.isArray(intake.removedJobs) && Array.isArray(jobs.ids));
  const active = new Set(jobs.ids);
  ensure(active.size > 0 && active.size === jobs.ids.length && active.size === manifest.totals.openOpportunities);
  ensure(jobs.ids.every(isValidJobId) && intake.removedJobs.every(isValidJobId));
  // A board with no active jobs is still monitored. The repository facet
  // only counts boards with active openings, unlike the communities total.
  const expected = manifest.totals.communities ?? manifest.totals.repositories;
  ensure(status.totals.errors === 0 && status.items.length === expected
    && (status.totals.communities == null || status.totals.communities === expected)
    && status.items.every(item => !item.state || ['healthy', 'no-openings'].includes(item.state)));
  const monitored = new Set(status.items.map(x => sourceKey(x.repository)));
  ensure(monitored.size === expected);
  const alias = new Map(Object.entries(aliases.ids).map(([k, v]) => [sourceKey(k), v]));
  const live = (id) => active.has(id) || active.has(alias.get(sourceKey(id)));
  const removed = new Set(intake.removedJobs);
  const excluded = new Set(catalog.repositories.flatMap(r =>
    (r.excludedIssues ?? []).map(i => sourceKey(r.repository + '#' + i.number))));
  const result = {
    removedHistory: removed.size, activeAgain: [...removed].filter(live).length,
    activeAgainWithReceipts: 0, absentWithReceipts: 0, outsideCurrentCatalog: 0,
    explicitlyExcludedWithReceipts: 0, historicalReceipts: 0,
    byChannel: Object.fromEntries(channels.map(c => [c, 0])),
  };
  for (const { item, posts } of registry.entries.values()) {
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
  const [command, value] = process.argv.slice(2);
  ensure(!command || (!process.env.GITHUB_ACTIONS && !process.env.CI
    && (['--review', '--pending'].includes(command) || (command === '--lookup' && value))));
  const data = resolve(existsSync('dependencies/data-pipeline') ? 'dependencies/data-pipeline' : '../data-pipeline');
  const api = resolve(data, 'snapshots/opportunities/api');
  const read = async (dir, file) => JSON.parse(await readFile(resolve(dir, file + '.json'), 'utf8'));
  const [queue, publications] = await Promise.all([read('state', 'queue'), read('state', 'publications')]);
  const registry = buildPostRegistry({ queue, publications });
  if (command === '--lookup') {
    // A standalone publisher clone can still resolve its own IDs and native links.
    const aliases = existsSync(resolve(api, 'aliases.json')) ? await read(api, 'aliases') : { ids: {} };
    console.log(JSON.stringify(lookup(registry, aliases, value), null, 2));
    return;
  }
  const [intake, manifest, jobs, aliases, status, catalog] = await Promise.all([
    read('state', 'intake'), read(api, 'manifest'), read(api, 'job-ids'),
    read(api, 'aliases'), read(api, 'status'), read(data, 'src/modules/catalog/repositories'),
  ]);
  const summary = audit({ intake, queue, publications, manifest, jobs, aliases, status, catalog }, registry);
  const issues = new Map();
  const countries = resolve(data, 'snapshots/opportunities/countries');
  for (const country of await readdir(countries)) {
    if (!/^[a-z]{2}$/u.test(country)) continue;
    const dir = resolve(countries, country, 'repositories');
    for (const file of await readdir(dir)) {
      if (!/^[\w.-]+\.json$/u.test(file)) continue;
      const shard = await read(dir, file.slice(0, -5));
      for (const entry of shard.items) issues.set(sourceKey(entry.sourceId), entry);
    }
  }
  const excluded = new Set(catalog.repositories.flatMap(r =>
    (r.excludedIssues ?? []).map(i => sourceKey(r.repository + '#' + i.number))));
  const { totals, pending } = reviewInventory(registry, aliases, issues, excluded);
  if (command === '--review' || command === '--pending') {
    for (const { reason, post } of pending) {
      if (command === '--pending' && (reason === 'legacy' || (['closed', 'excluded'].includes(reason)
        && !['twitter', 'instagram', 'instagramStory'].includes(post.channel)))) continue;
      console.log(JSON.stringify({ reason, ...localPostInfo(post) }));
    }
    return;
  }
  const flagged = pending.filter(r => !['legacy', 'excluded', 'closed'].includes(r.reason));
  if (flagged.length) {
    console.log('::warning::Review ' + flagged.length + ' receipts in the workflow summary.');
    writeReview(flagged);
  }
  summary.inventory = totals;
  console.log('Read-only inventory. Counts are historical receipts, not confirmed live posts.');
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  report().catch(() => {
    console.error('Inventory unavailable or inconsistent. No external actions performed.');
    process.exitCode = 1;
  });
}
