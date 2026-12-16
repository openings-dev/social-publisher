import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audit } from '../src/cli/audit-post-coverage.mjs';

const active = 'gh_' + 'a'.repeat(24);
const prior = 'gh_' + 'b'.repeat(24);
const source = 'example/jobs';
const sample = () => {
  const receipt = { id: '1', status: 'published' };
  return {
    intake: { schemaVersion: 3, removedJobs: [prior] },
    queue: { schemaVersion: 3, items: [{
      jobId: prior, sourceId: source + '#2', threads: { status: 'published', result: receipt },
    }] },
    publications: { schemaVersion: 3, jobs: { [prior]: { threads: receipt } } },
    manifest: { totals: { openOpportunities: 1, repositories: 1 } },
    status: { totals: { errors: 0 }, items: [{ repository: source }] },
    jobs: { ids: [active] }, aliases: { ids: {} },
    catalog: { repositories: [{ repository: source }] },
  };
};

test('absence alone does not mean an explicit exclusion and repeated receipts count once', () => {
  const data = sample();
  const result = audit(data);
  assert.equal(result.historicalReceipts, 1);
  assert.equal(result.explicitlyExcludedWithReceipts, 0);
  assert.ok(!JSON.stringify(result).includes(prior));
});

test('open IDs and aliases take precedence over removal history and exclusions', () => {
  for (const kind of ['open', 'alias', 'source']) {
    const data = sample();
    data.catalog.repositories[0].excludedIssues = [{ number: 2 }];
    if (kind === 'open') data.jobs.ids = [prior];
    else data.aliases.ids[kind === 'alias' ? prior : 'Example/Jobs#2'] = active;
    assert.equal(audit(data).activeAgainWithReceipts, 1);
    assert.equal(audit(data).historicalReceipts, 0);
  }
});

test('keeps explicit exclusions distinct from sources outside current scope', () => {
  const data = sample();
  data.catalog.repositories[0].excludedIssues = [{ number: 2 }];
  assert.equal(audit(data).explicitlyExcludedWithReceipts, 1);
  data.status.items[0].repository = 'other/board';
  assert.equal(audit(data).outsideCurrentCatalog, 1);
});

test('retained and reconciled versions count, an old replacement is not double counted', () => {
  const data = sample();
  const retained = { id: '2', status: 'reconciled' };
  data.publications.jobs[prior].metaMigration = {
    history: [{ threads: { previous: { id: '3', status: 'published' }, cleanup: 'retained', replacement: retained } }],
    threads: { previous: retained, cleanup: 'retained', replacement: data.publications.jobs[prior].threads },
  };
  assert.equal(audit(data).byChannel.threads, 3);
});

test('rejects failed crawls, empty feeds and mismatched records', () => {
  for (const mutate of [x => x.status.totals.errors++, x => x.jobs.ids.pop(),
    x => x.queue.items.pop(), x => x.manifest.totals.openOpportunities++]) {
    const data = sample();
    mutate(data);
    assert.throws(() => audit(data));
  }
});

test('the manifest distinguishes active repositories from all monitored communities', () => {
  const data = sample();
  data.status.items.push({ repository: 'silent/jobs', state: 'no-openings' });
  data.manifest.totals.communities = 2;
  data.status.totals.communities = 2;
  assert.equal(audit(data).historicalReceipts, 1);
  data.status.items.pop();
  assert.throws(() => audit(data));
});
