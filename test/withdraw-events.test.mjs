import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli/withdraw-posts.mjs', import.meta.url));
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

test('independent catalog cursor catches a missed exclusion even with an unchanged manifest', t => {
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
  const event = { workflow_run: { name: 'Publish social jobs', event: 'schedule', conclusion: 'success',
    head_repository: { full_name: publisher }, head_branch: 'main', head_sha: head } };

  function preview(name, body, cursor = '', checked = '', baseline = start) {
    write(root, 'event', { ...body, repository: { full_name: publisher } });
    const output = join(root, 'counts');
    writeFileSync(output, '');
    execFileSync(process.execPath, [cli, '--preview'], { cwd: root, stdio: 'pipe', env: {
      PATH: process.env.PATH, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: join(root, 'event.json'),
      GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: publisher, GITHUB_OUTPUT: output,
      PREVIOUS_CATALOG: cursor && 'catalog-cursor-v1-preview-' + cursor, CHECKED_REVISION: checked, CATALOG_BASELINE: baseline, PUBLISHER_BASELINE: head,
    } });
    return readFileSync(output, 'utf8').trim();
  }

  assert.equal(preview('workflow_run', event), 'matched=0');
  assert.equal(preview('workflow_run', event, start), 'matched=1');
  assert.equal(preview('workflow_run', event, last), 'matched=0');
  const dispatch = { action: 'openings_source_removed_v1', client_payload: {
    schema_version: 1, source_repository: 'openings-dev/data-pipeline',
    previous_commit: start, source_commit: removed, data_hash: hash, event_id: 'openings:data:' + removed,
  } };
  assert.equal(preview('repository_dispatch', dispatch), 'matched=1');
  assert.throws(() => preview('repository_dispatch', dispatch, '', '', removed));
  assert.throws(() => preview('workflow_run', event, start, '', last));
  assert.throws(() => preview('repository_dispatch', { ...dispatch, client_payload: {
    ...dispatch.client_payload, data_hash: '0'.repeat(64),
  } }));
  assert.throws(() => preview('workflow_run', { workflow_run: { ...event.workflow_run, event: 'pull_request' } }, start));

  write(data, api + 'aliases', { ids: { [other]: other, [id]: other } });
  commit(data, '.');
  assert.equal(preview('workflow_run', event, start, last), 'matched=0');
  assert.equal(preview('repository_dispatch', dispatch), 'matched=0');
});
