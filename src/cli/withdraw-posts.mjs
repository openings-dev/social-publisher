import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { audit } from './audit-post-coverage.mjs';
import { buildPostRegistry } from '../modules/publishing/withdraw-registry.mjs';
import { writeReview } from '../modules/publishing/withdraw-review.mjs';
import { sha256 } from '../shared/hash.mjs';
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

function snapshot(commit, directory = data) {
  const file = name => read(directory, commit, api + name + '.json');
  const result = { manifest: file('manifest'), jobs: file('job-ids'), aliases: file('aliases'),
    status: file('status'), catalog: read(directory, commit, catalog) };
  if (commit === 'HEAD') {
    result.shards = new Map();
    result.holds = new Set();
    const paths = git(directory, 'ls-tree', '-r', '--name-only', commit, 'snapshots/opportunities/countries')
      .split('\n').filter(path => /^snapshots\/opportunities\/countries\/[a-z]{2}\/repositories\/[\w.-]+\.json$/u.test(path));
    for (const path of paths) {
      const shard = read(directory, commit, path);
      result.shards.set(path, shard);
      for (const [key, item] of records(shard)) {
        if (item.publicationHold) {
          result.holds.add(key);
          result.holds.add(item.id);
        }
      }
    }
  }
  return result;
}

export function closedInventory(directory = data) {
  return {
    state: publisher('HEAD'), current: snapshot('HEAD', directory),
    visibility: read(directory, 'HEAD', api + 'visibility.json'),
    publisherHead: git('.', 'rev-parse', 'HEAD'), catalogHead: git(directory, 'rev-parse', 'HEAD'),
  };
}

const exclusions = s => new Set(s.catalog.repositories.flatMap(r =>
  (r.excludedIssues ?? []).map(i => lower(r.repository + '#' + i.number))));
const aliases = s => new Map(Object.entries(s.aliases.ids).map(([key, id]) => [lower(key), id]));

export function guard(s) {
  const active = new Set(s.jobs.ids);
  const links = aliases(s);
  check(active.size && [...active].every(id => links.get(id) === id)
    && [...links.values()].every(id => active.has(id)));
  return key => active.has(key) || links.has(key) || s.holds?.has(key);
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
    // A missing item may have expired, failed validation, or fallen out of
    // pagination. Only a positive closure signal permits automatic retirement.
    if (!includeClosed) continue;
    for (const [key, item] of old) {
      const closed = [updated.get(key), now.get(key)];
      if (!item.publicationHold && item.issueState === 'open' && closed.every(next =>
        next?.issueState === 'closed' && !next.publicationHold && next.id === item.id)) targets.add(key);
    }
  }
  return targets;
}

export function plan({ state, before, after, current, shards = [], removedState, includeClosed = false,
  registry = buildPostRegistry(state) }) {
  for (const s of [before, after, current]) audit({ ...state, ...s }, registry);
  guard(before);
  const was = aliases(before);
  const inEvent = guard(after);
  const live = guard(current);
  const protectedIds = new Set();
  for (const [key, id] of was) {
    if (inEvent(key) || live(key)) protectedIds.add(id);
  }
  const targets = affectedSources(before, after, current, shards, includeClosed);
  const posts = new Map();
  function collect(source, key, id) {
    if (!id || [id, key].some(k => live(k) || inEvent(k) || protectedIds.has(was.get(k)))) return;
    const oldId = was.get(key);
    if (oldId && oldId !== id) return;
    for (const [identity, post] of source.entries.get(id).posts) {
      check(!registry.byIdentity.has(identity) || registry.byIdentity.get(identity).receipt.jobId === id);
      posts.set(identity, post);
    }
  }
  for (const key of targets) collect(registry, key, registry.bySource.get(key));
  if (removedState) {
    const previous = buildPostRegistry(removedState.before);
    audit({ ...removedState.before, ...current }, previous);
    const excluded = exclusions(current);
    for (const [key, id] of previous.bySource) {
      // A maintenance change to the publisher queue alone must never revoke posts.
      if (!registry.entries.has(id) && !removedState.after.has(id) && excluded.has(key)) collect(previous, key, id);
    }
  }
  return [...posts.values()];
}

// Save only verified revision hashes and an opaque position for large runs.
// A resumed batch re-checks eligibility against HEAD, never cached receipts.
function checkpoint(cacheKey, mode, head) {
  check(sha(head));
  if (!cacheKey) return { before: head };
  const scope = ['removed', 'closed'].includes(mode) ? mode : 'preview';
  const prefix = 'catalog-cursor-v1-' + scope + '-';
  check(cacheKey.startsWith(prefix));
  const parts = cacheKey.slice(prefix.length).split('.');
  const [before, through, position] = parts;
  check(sha(before) && (parts.length === 1 || (parts.length === 3 && sha(through)
    && /^[a-f0-9]{64}$/u.test(position))));
  return { before, through, position };
}

export function previousCatalog(cacheKey, mode, head) {
  return checkpoint(cacheKey, mode, head).before;
}

export function selectBatch(posts, position = '') {
  const ordered = new Map();
  for (const post of posts) {
    const key = sha256(post.receipt.jobId);
    if (key <= position) continue;
    if (!ordered.has(key)) ordered.set(key, []);
    ordered.get(key).push(post);
  }
  const keys = [...ordered.keys()].sort();
  const limit = 5;
  return {
    posts: keys.slice(0, limit).flatMap(key => ordered.get(key)),
    resumeAfter: keys.length > limit ? keys[limit - 1] : null,
  };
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
    const { before, through, position } = checkpoint(cursor, mode, after);
    if (through) verifyRange(data, through, after);
    verifyRange(data, before, after);
    // Bound each catch-up window. A prolonged outage must not stall the
    // cursor forever once more than 64 commits have accumulated.
    const stop = through || git(data, 'rev-list', '--first-parent', '--reverse', before + '..' + after)
      .split('\n')[63] || after;
    return { before, after: stop, position };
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
  return rangePosts(eventName, mode, sourceRange(eventName, event, mode, cursor));
}

function rangePosts(eventName, mode, range) {
  const state = publisher('HEAD');
  const registry = buildPostRegistry(state);
  const current = snapshot('HEAD');
  if (range.removedState) return plan({ state, current, before: current, after: current,
    registry, removedState: range.removedState, includeClosed: mode === 'closed' });
  const { before, after, hash } = range;
  verifyRange(data, before, after);
  if (process.env.CATALOG_BASELINE) verifyRange(data, process.env.CATALOG_BASELINE, before);
  if (eventName === 'repository_dispatch') check(snapshot(after).manifest.dataHash === hash);
  if (before === after) {
    audit({ ...state, ...current }, registry);
    guard(current);
    return [];
  }
  const commits = git(data, 'rev-list', '--first-parent', '--reverse', before + '..' + after).split('\n');
  check(commits.length <= 64 && commits.every(sha) && git(data, 'rev-parse', commits[0] + '^') === before);
  const matched = new Map();
  let previous = before;
  for (const commit of commits) {
    for (const post of matchRevision(state, current, previous, commit, mode, registry)) {
      const key = post.channel + ':' + (post.receipt.uri || post.receipt.id);
      check(!matched.has(key) || matched.get(key).receipt.jobId === post.receipt.jobId);
      matched.set(key, post);
    }
    previous = commit;
  }
  return [...matched.values()];
}

function matchRevision(state, current, before, after, mode, registry) {
  const next = snapshot(after);
  const modified = git(data, 'diff', '--name-only', '--diff-filter=M', before, after, '--',
    'snapshots/opportunities/countries').split('\n').filter(path => current.shards.has(path));
  const shards = modified.map(path => [read(data, before, path), read(data, after, path), current.shards.get(path)]);
  return plan({ state, registry, before: snapshot(before), after: next, current, shards, includeClosed: mode === 'closed' });
}

const manual = async () => 'unsupported';
const providers = { bluesky: withdrawDirect, mastodon: withdrawDirect, threads: withdrawMeta,
  instagram: manual, instagramStory: manual, linkedin: withdrawBuffer, twitter: manual };

export async function execute(posts, handlers = providers, wait = delay, report = () => {}) {
  const totals = {};
  for (const { channel, receipt } of posts) {
    let result = await handlers[channel](channel, receipt);
    if (result === 'retry') {
      await wait(2000);
      result = await handlers[channel](channel, receipt);
    }
    check(['deleted', 'absent', 'blocked', 'unsupported', 'retry'].includes(result));
    report({ channel, receipt }, result);
    const counts = totals[channel] ??= {};
    counts[result] = (counts[result] ?? 0) + 1;
  }
  return totals;
}

async function run() {
  const { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path, GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY, GITHUB_REF, SOCIAL_WITHDRAWAL_MODE: mode } = process.env;
  check(GITHUB_REPOSITORY === repo && GITHUB_REF === 'refs/heads/main');
  const event = JSON.parse(readFileSync(path, 'utf8'));
  const cursor = process.env.PREVIOUS_CATALOG;
  check(event.repository.full_name === repo);
  const range = sourceRange(name, event, mode, cursor);
  const all = rangePosts(name, mode, range);
  const { posts, resumeAfter } = selectBatch(all, range.position);
  const signature = sha256(JSON.stringify(posts.map(p => [p.channel, p.receipt.jobId, p.receipt.uri || p.receipt.id])));
  if (process.argv[2] === '--preview') {
    console.log('Matched receipts:', all.length, 'Current batch:', posts.length);
    appendFileSync(output, 'matched=' + posts.length + '\n');
    if (process.env.GITHUB_ACTIONS) {
      appendFileSync(output, 'batch=' + signature + '\n');
      if (name === 'workflow_run' || (name === 'repository_dispatch' && resumeAfter && !cursor)) {
        const next = resumeAfter ? [range.before, range.after, resumeAfter].join('.') : range.after;
        appendFileSync(output, 'checkpoint=' + next + '\n');
      }
    }
    if (resumeAfter) {
      console.log('::notice::Additional verified jobs deferred to scheduled reconciliation.');
      if (name === 'push') writeReview(all.filter(post => !posts.includes(post))
        .map(post => ({ post, reason: 'publisher batch limit' })));
    }
    return;
  }
  check(process.argv[2] === '--apply' && ['removed', 'closed'].includes(mode)
    && signature === process.env.PREVIEW_BATCH
    && sha(process.env.CATALOG_BASELINE) && sha(process.env.PUBLISHER_BASELINE));
  const pending = [];
  const totals = await execute(posts, providers, delay, (post, result) => {
    if (result !== 'deleted' && result !== 'absent') pending.push({ post, reason: result });
  });
  writeReview(pending);
  console.log(JSON.stringify(totals));
  for (const [channel, counts] of Object.entries(totals)) {
    if (counts.unsupported) console.log('::warning::' + channel + ' needs manual removal for ' + counts.unsupported + ' publication(s).');
    if (counts.blocked) console.log('::error::' + channel + ' could not verify account access or publication identity.');
  }
  if (Object.values(totals).some(c => c.blocked || c.retry)) {
    // Escalate after a bounded retry. Don't let one channel starve later jobs.
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(output, 'review_recorded=true\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch(() => {
    console.error('Publication withdrawal could not be verified. Review the event before retrying.');
    process.exitCode = 1;
  });
}
