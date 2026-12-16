import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli/withdraw-posts.mjs', import.meta.url));
const workflow = readFileSync(new URL('../.github/workflows/post-coverage.yml', import.meta.url), 'utf8');
const schedule = '47 1-23/2 * * *';
const publisher = 'openings-dev/social-publisher';
const repository = 'example/jobs';
const id = 'gh_' + 'a'.repeat(24);
const other = 'gh_' + 'b'.repeat(24);
const hash = 'a'.repeat(64);
const receipt = { status: 'published', id: '321', url: 'https://example.invalid/post/321' };

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}
function write(cwd, file, value) {
  const path = join(cwd, file + '.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function commit(cwd, folder) {
  git(cwd, 'add', folder);
  git(cwd, 'commit', '--quiet', '--allow-empty', '-m', 'Fixture');
  return git(cwd, 'rev-parse', 'HEAD');
}

test('withdrawals run independently of social delivery and retain the catalog and manual triggers', () => {
  assert.ok(workflow.includes(`  schedule:\n    - cron: '${schedule}'`));
  assert.doesNotMatch(workflow, /workflow_run|Publish social jobs|npm run publish/u);
  assert.match(workflow, /repository_dispatch:\s+types: \[openings_source_committed_v1, openings_source_removed_v1\]/u);
  assert.match(workflow, /push:\s+branches: \[main\]\s+paths: \[state\/queue.json, state\/publications.json, state\/intake.json\]/u);
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+check_accounts:/u);
  assert.ok(workflow.includes("github.repository == 'openings-dev/social-publisher'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
  assert.match(workflow, /permissions:\s+contents: read/u);
});

test('the withdrawal schedule catches a missed exclusion even with an unchanged manifest', t => {
  const root = mkdtempSync(join(tmpdir(), 'publisher-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'dependencies/data-pipeline');
  mkdirSync(data, { recursive: true });
  for (const dir of [root, data]) git(dir, 'init', '--quiet', '-b', 'main');
  const api = 'snapshots/opportunities/api/';
  const catalog = 'src/modules/catalog/repositories';
  write(data, api + 'manifest', { dataHash: hash, totals: { openOpportunities: 1, repositories: 1 } });
  write(data, api + 'job-ids', { ids: [other] });
  write(data, api + 'aliases', { ids: { [other]: other } });
  write(data, api + 'status', { totals: { errors: 0 }, items: [{ repository, state: 'healthy' }] });
  write(data, catalog, { repositories: [{ repository }] });
  const start = commit(data, '.');
  write(root, 'state/queue', { schemaVersion: 3, items: [{ jobId: id, sourceId: repository + '#1' }] });
  write(root, 'state/publications', { schemaVersion: 3, jobs: { [id]: { threads: receipt } } });
  write(root, 'state/intake', { schemaVersion: 3, removedJobs: [], processedSnapshot: { commit: start, dataHash: hash } });
  const head = commit(root, 'state');
  write(data, catalog, { repositories: [{ repository, excludedIssues: [{ number: 1 }] }] });
  const removed = commit(data, '.');
  const last = commit(data, '.');
  const event = { schedule };

  function preview(name, body, cursor = '', checked = '', baseline = start, sha = head) {
    write(root, 'event', { ...body, repository: { full_name: publisher } });
    const output = join(root, 'counts');
    writeFileSync(output, '');
    execFileSync(process.execPath, [cli, '--preview'], { cwd: root, stdio: 'pipe', env: {
      PATH: process.env.PATH, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: join(root, 'event.json'),
      GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: publisher, GITHUB_OUTPUT: output, GITHUB_SHA: sha,
      PREVIOUS_CATALOG: cursor && 'catalog-cursor-v1-preview-' + cursor, CHECKED_REVISION: checked, CATALOG_BASELINE: baseline, PUBLISHER_BASELINE: head,
    } });
    return readFileSync(output, 'utf8').trim();
  }

  assert.equal(preview('schedule', event), 'matched=0');
  assert.equal(preview('schedule', event, start), 'matched=1');
  assert.equal(preview('schedule', event, last), 'matched=0');
  const dispatch = { action: 'openings_source_removed_v1', client_payload: {
    schema_version: 1, source_repository: 'openings-dev/data-pipeline',
    previous_commit: start, source_commit: removed, data_hash: hash, event_id: 'openings:data:' + removed,
  } };
  assert.equal(preview('repository_dispatch', dispatch), 'matched=1');
  assert.equal(preview('repository_dispatch', { ...dispatch, action: 'openings_source_committed_v1' }), 'matched=1');
  assert.throws(() => preview('repository_dispatch', dispatch, '', '', removed));
  assert.throws(() => preview('schedule', event, start, '', last));
  assert.throws(() => preview('repository_dispatch', { ...dispatch, client_payload: {
    ...dispatch.client_payload, data_hash: '0'.repeat(64),
  } }));
  assert.throws(() => preview('workflow_run', event, start));
  assert.throws(() => preview('schedule', { schedule: '17 */2 * * *' }, start));
  assert.throws(() => preview('schedule', event, start, '', start, removed));

  write(data, api + 'aliases', { ids: { [other]: other, [id]: other } });
  commit(data, '.');
  assert.equal(preview('schedule', event, start, last), 'matched=0');
  assert.equal(preview('repository_dispatch', dispatch), 'matched=0');
});

test('large closed groups resume with a fresh catalog check and only opaque manual references', t => {
  const root = mkdtempSync(join(tmpdir(), 'publisher-batches-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'dependencies/data-pipeline');
  mkdirSync(data, { recursive: true });
  for (const dir of [root, data]) git(dir, 'init', '--quiet', '-b', 'main');
  const api = 'snapshots/opportunities/api/';
  const sources = Array.from({ length: 8 }, (_, i) => ({
    sourceId: repository + '#' + (i + 1),
    id: 'gh_' + String(i).padStart(24, '0'),
    issueState: 'open',
  }));
  const shard = 'snapshots/opportunities/countries/br/repositories/example-jobs';
  function snapshot(items) {
    const ids = [other, ...items.filter(i => i.issueState === 'open' && !i.publicationHold).map(i => i.id)];
    write(data, api + 'manifest', { dataHash: hash, totals: { openOpportunities: ids.length, repositories: 1 } });
    write(data, api + 'job-ids', { ids });
    write(data, api + 'aliases', { ids: Object.fromEntries(ids.map(id => [id, id])) });
    write(data, api + 'status', { totals: { errors: 0 }, items: [{ repository, state: 'healthy' }] });
    write(data, 'src/modules/catalog/repositories', { repositories: [{ repository }] });
    write(data, shard, { repository, totals: { opportunities: items.length }, items });
    return commit(data, '.');
  }
  const start = snapshot(sources);
  const until = snapshot(sources.map((s, i) => i === 0
    ? { ...s, publicationHold: true } : { ...s, issueState: 'closed' }));
  const items = sources.map(({ id, sourceId }, i) => ({ jobId: id, sourceId, instagram: {
    status: 'published', result: { id: String(i + 1), status: 'published', url: 'https://instagram.com/p/Reel' + i },
  } }));
  write(root, 'state/queue', { schemaVersion: 3, items });
  write(root, 'state/publications', { schemaVersion: 3, jobs: {} });
  write(root, 'state/intake', { schemaVersion: 3, removedJobs: [] });
  const head = commit(root, 'state');
  write(root, 'event', { repository: { full_name: publisher }, schedule });
  const summary = join(root, 'summary');
  const output = join(root, 'outputs');
  function run(cursor, batch) {
    writeFileSync(output, '');
    execFileSync(process.execPath, [cli, batch ? '--apply' : '--preview'], { cwd: root, stdio: 'pipe', env: {
      PATH: process.env.PATH, GITHUB_EVENT_NAME: 'schedule', GITHUB_SHA: head, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary,
      GITHUB_EVENT_PATH: join(root, 'event.json'), GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: publisher,
      GITHUB_OUTPUT: output, PREVIOUS_CATALOG: 'catalog-cursor-v1-closed-' + cursor, PREVIEW_BATCH: batch,
      SOCIAL_WITHDRAWAL_MODE: 'closed', CATALOG_BASELINE: start, PUBLISHER_BASELINE: head,
    } });
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(s => s.split('=')));
  }
  const first = run(start);
  assert.equal(first.matched, '5');
  assert.ok(first.checkpoint.startsWith(start + '.' + until + '.'));
  assert.throws(() => run(start, '0'.repeat(64)));
  run(start, first.batch);
  const second = run(first.checkpoint);
  assert.equal(second.matched, '2');
  assert.equal(second.checkpoint, until);
  run(first.checkpoint, second.batch);
  const text = readFileSync(summary, 'utf8');
  assert.doesNotMatch(text, /gh_|http|Reel/u);
  assert.equal(new Set(text.match(/[0-9a-f]{24}/gu)).size, 7);
  snapshot(sources);
  assert.equal(run(first.checkpoint).matched, '0');
  assert.throws(() => run(first.checkpoint, second.batch));
});
