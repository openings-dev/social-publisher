import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { audit, receipts } from './audit-post-coverage.mjs';
import { buildRuntimeMetadata } from './mask-workflow-runtime.mjs';
import { withdrawDirect } from '../modules/publishing/withdraw-direct.mjs';
import { withdrawMeta } from '../modules/publishing/withdraw-meta.mjs';
import { withdrawBuffer } from '../modules/publishing/withdraw-buffer.mjs';
import { isValidJobId } from '../shared/job-id.mjs';

const data = resolve('dependencies/data-pipeline');
const api = 'snapshots/opportunities/api/';
const catalog = 'src/modules/catalog/repositories.json';
const repo = 'openings-dev/social-publisher';
const check = ok => { if (!ok) throw new Error('Invalid withdrawal context'); };
const lower = value => value.toLowerCase();
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value) && !/^0+$/u.test(value);
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
}).trim();
const read = (cwd, commit, file) => JSON.parse(git(cwd, 'show', commit + ':' + file));

function verifyRange(cwd, before, after) {
  check(sha(before) && sha(after));
  git(cwd, 'merge-base', '--is-ancestor', before, after);
  git(cwd, 'merge-base', '--is-ancestor', after, 'HEAD');
}

function publisher(commit) {
  const state = name => read('.', commit, 'state/' + name + '.json');
  return { intake: state('intake'), queue: state('queue'), publications: state('publications') };
}

function snapshot(commit) {
  const file = name => read(data, commit, api + name + '.json');
  return { manifest: file('manifest'), jobs: file('job-ids'), aliases: file('aliases'),
    status: file('status'), catalog: read(data, commit, catalog) };
}

const exclusions = s => new Set(s.catalog.repositories.flatMap(r =>
  (r.excludedIssues ?? []).map(i => lower(r.repository + '#' + i.number))));
const aliases = s => new Map(Object.entries(s.aliases.ids).map(([key, id]) => [lower(key), id]));

function guard(s) {
  const active = new Set(s.jobs.ids);
  const links = aliases(s);
  check(active.size && [...active].every(id => links.get(id) === id)
    && [...links.values()].every(id => active.has(id)));
  return key => active.has(key) || links.has(key);
}

function records(shard) {
  const entries = new Map();
  check(Array.isArray(shard.items) && shard.items.length === shard.totals.opportunities);
  for (const item of shard.items) {
    const key = lower(item.sourceId);
    check(key.split('#')[0] === lower(shard.repository) && /#[1-9]\d*$/u.test(key)
      && isValidJobId(item.id) && !entries.has(key) && ['open', 'closed'].includes(item.issueState));
    entries.set(key, item);
  }
  return entries;
}

// An issue falling off a rolling feed, an entire board disappearing, or a failed
// crawl is not evidence of a takedown. Only compare intact shards for the same board.
export function affectedSources(before, after, current, shards, includeClosed) {
  const prior = exclusions(before);
  const latest = exclusions(current);
  const oldAliases = aliases(before);
  const targets = new Set([...exclusions(after)].filter(key =>
    latest.has(key) && (!prior.has(key) || oldAliases.has(key))));
  for (const [oldShard, newShard, liveShard] of shards) {
    const name = lower(oldShard.repository);
    check([newShard, liveShard].every(s => lower(s.repository) === name));
    const states = [before, after, current].map(s =>
      s.status.items.find(r => lower(r.repository) === name)?.state);
    if (!states.every(state => ['healthy', 'no-openings'].includes(state))) continue;
    const old = records(oldShard);
    const updated = records(newShard);
    const now = records(liveShard);
    // A refresh may drop an issue even without adding one (e.g. a PR took its place).
    // Only infer a direct edit on the same generation of a healthy, nonempty shard.
    const edited = states.every(state => state === 'healthy') && updated.size && now.size
      && typeof oldShard.generatedAt === 'string' && Number.isFinite(Date.parse(oldShard.generatedAt))
      && oldShard.generatedAt === newShard.generatedAt && [...updated.keys()].every(key => old.has(key));
    for (const [key, item] of old) {
      if (edited && !updated.has(key) && !now.has(key)) targets.add(key);
      if (includeClosed && item.issueState === 'open' && updated.get(key)?.issueState === 'closed'
        && now.get(key)?.issueState === 'closed') targets.add(key);
    }
  }
  return targets;
}

export function plan({ state, before, after, current, shards = [], removedState, includeClosed = false }) {
  for (const s of [before, after, current]) audit({ ...state, ...s });
  guard(before);
  const was = aliases(before);
  const inEvent = guard(after);
  const live = guard(current);
  const protectedIds = new Set();
  for (const [key, id] of was) {
    if (inEvent(key) || live(key)) protectedIds.add(id);
  }
  const targets = affectedSources(before, after, current, shards, includeClosed);
  const owners = new Map();
  const posts = new Map();
  const retained = new Set(state.queue.items.map(item => item.jobId));
  function collect(source, removedOnly) {
    for (const item of source.queue.items) {
      const id = item.jobId;
      const key = lower(item.sourceId);
      const eligible = (removedOnly ? !retained.has(id) && !removedState.after.has(id) : targets.has(key))
        && ![id, key].some(k => live(k) || inEvent(k) || protectedIds.has(was.get(k)));
      for (const [identity, post] of receipts(item, source.publications.jobs[id])) {
        check(!owners.has(identity) || owners.get(identity) === id);
        owners.set(identity, id);
        if (eligible) posts.set(identity, post);
      }
    }
  }
  collect(state, false);
  if (removedState) {
    audit({ ...removedState.before, ...current });
    collect(removedState.before, true);
  }
  return [...posts.values()];
}

// Only the last successfully inspected catalog revision is cached. Never restore
// files or infer a historical batch from an empty/expired checkpoint.
export function previousCatalog(cacheKey, mode, head) {
  check(sha(head));
  if (!cacheKey) return head;
  const scope = ['removed', 'closed'].includes(mode) ? mode : 'preview';
  const prefix = 'catalog-cursor-v1-' + scope + '-';
  check(cacheKey.startsWith(prefix));
  const previous = cacheKey.slice(prefix.length);
  check(sha(previous));
  return previous;
}

function sourceRange(eventName, event, mode, cursor) {
  if (eventName === 'repository_dispatch') {
    check(['openings_source_committed_v1', 'openings_source_removed_v1'].includes(event.action));
    const metadata = buildRuntimeMetadata({ kind: 'social', eventName,
      event: { ...event, action: 'openings_source_committed_v1' }, runId: '1', runAttempt: '1' });
    return { before: event.client_payload.previous_commit, after: metadata.SOURCE_EVENT_COMMIT,
      hash: metadata.SOURCE_EVENT_DATA_HASH };
  }
  if (eventName === 'workflow_run') {
    const run = event.workflow_run;
    check(run.head_branch === 'main' && run.head_repository.full_name === repo && run.conclusion === 'success'
      && run.name === 'Publish social jobs' && run.event === 'schedule' && sha(run.head_sha));
    git('.', 'merge-base', '--is-ancestor', run.head_sha, 'HEAD');
    const after = process.env.CHECKED_REVISION || git(data, 'rev-parse', 'HEAD');
    return { before: previousCatalog(cursor, mode, after), after };
  }
  check(eventName === 'push' && event.ref === 'refs/heads/main' && !event.forced && !event.deleted);
  verifyRange('.', event.before, event.after);
  if (process.env.PUBLISHER_BASELINE) verifyRange('.', process.env.PUBLISHER_BASELINE, event.before);
  const after = publisher(event.after);
  const current = snapshot('HEAD');
  audit({ ...after, ...current });
  return { removedState: { before: publisher(event.before), after: new Set(after.queue.items.map(i => i.jobId)) } };
}

export function eventPosts(eventName, event, mode, cursor) {
  check(event.repository.full_name === repo);
  const state = publisher('HEAD');
  const current = snapshot('HEAD');
  const range = sourceRange(eventName, event, mode, cursor);
  if (range.removedState) return plan({ state, current, before: current, after: current, removedState: range.removedState });
  const { before, after, hash } = range;
  verifyRange(data, before, after);
  if (process.env.CATALOG_BASELINE) verifyRange(data, process.env.CATALOG_BASELINE, before);
  if (eventName === 'repository_dispatch') check(snapshot(after).manifest.dataHash === hash);
  if (before === after) {
    audit({ ...state, ...current });
    guard(current);
    return [];
  }
  const commits = git(data, 'rev-list', '--first-parent', '--reverse', before + '..' + after).split('\n');
  check(commits.length <= 64 && commits.every(sha) && git(data, 'rev-parse', commits[0] + '^') === before);
  const matched = new Map();
  let previous = before;
  for (const commit of commits) {
    for (const post of matchRevision(state, current, previous, commit, mode)) {
      const key = post.channel + ':' + (post.receipt.uri || post.receipt.id);
      check(!matched.has(key) || matched.get(key).receipt.jobId === post.receipt.jobId);
      matched.set(key, post);
    }
    previous = commit;
  }
  return [...matched.values()];
}

function matchRevision(state, current, before, after, mode) {
  const next = snapshot(after);
  const files = (commit) => git(data, 'ls-tree', '-r', '--name-only', commit, 'snapshots/opportunities/countries')
    .split('\n').filter(path => /^snapshots\/opportunities\/countries\/[a-z]{2}\/repositories\/[\w.-]+\.json$/u.test(path));
  const paths = new Set(files('HEAD'));
  const modified = git(data, 'diff', '--name-only', '--diff-filter=M', before, after, '--',
    'snapshots/opportunities/countries').split('\n').filter(path => paths.has(path));
  const shards = modified.map(path => [before, after, 'HEAD'].map(ref => read(data, ref, path)));
  return plan({ state, before: snapshot(before), after: next, current, shards, includeClosed: mode === 'closed' });
}

const providers = { bluesky: withdrawDirect, mastodon: withdrawDirect, threads: withdrawMeta,
  instagram: withdrawMeta, instagramStory: withdrawMeta, linkedin: withdrawBuffer, twitter: withdrawBuffer };

export async function execute(posts, handlers = providers, wait = delay) {
  const totals = {};
  for (const { channel, receipt } of posts) {
    let result = await handlers[channel](channel, receipt);
    if (result === 'retry') {
      await wait(2000);
      result = await handlers[channel](channel, receipt);
    }
    check(['deleted', 'absent', 'blocked', 'unsupported', 'retry'].includes(result));
    const counts = totals[channel] ??= {};
    counts[result] = (counts[result] ?? 0) + 1;
  }
  return totals;
}

async function run() {
  const { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path, GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY, GITHUB_REF, SOCIAL_WITHDRAWAL_MODE: mode } = process.env;
  check(GITHUB_REPOSITORY === repo && GITHUB_REF === 'refs/heads/main');
  const posts = eventPosts(name, JSON.parse(readFileSync(path, 'utf8')), mode, process.env.PREVIOUS_CATALOG);
  if (process.argv[2] === '--preview') {
    console.log('Matched receipts:', posts.length);
    appendFileSync(output, 'matched=' + posts.length + '\n');
    return;
  }
  check(process.argv[2] === '--apply' && ['removed', 'closed'].includes(mode)
    && sha(process.env.CATALOG_BASELINE) && sha(process.env.PUBLISHER_BASELINE));
  const totals = await execute(posts);
  console.log(JSON.stringify(totals));
  for (const [channel, counts] of Object.entries(totals)) {
    if (counts.unsupported) console.log('::warning::' + channel + ' needs manual removal for ' + counts.unsupported + ' publication(s).');
    if (counts.blocked) console.log('::error::' + channel + ' could not verify account access or publication identity.');
  }
  if (Object.values(totals).some(c => c.blocked || c.retry)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch(() => {
    console.error('Publication withdrawal could not be verified. Review the event before retrying.');
    process.exitCode = 1;
  });
}
