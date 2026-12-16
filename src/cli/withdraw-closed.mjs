import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { audit } from './audit-post-coverage.mjs';
import { readOnlyProbe } from './check-publication-access.mjs';
import { closedInventory, execute, guard } from './withdraw-posts.mjs';
import { withdrawDirect } from '../modules/publishing/withdraw-direct.mjs';
import { withdrawMeta } from '../modules/publishing/withdraw-meta.mjs';
import { buildPostRegistry, localPostInfo } from '../modules/publishing/withdraw-registry.mjs';
import { writeReview } from '../modules/publishing/withdraw-review.mjs';
import { sha256 } from '../shared/hash.mjs';

const repo = 'openings-dev/social-publisher';
const supported = new Map([['bluesky', withdrawDirect], ['mastodon', withdrawDirect], ['threads', withdrawMeta]]);
const requireMatch = ok => { if (!ok) throw new Error('Closed publication selection could not be verified.'); };

export function selectClosed(selection, { state, current, visibility }) {
  requireMatch(typeof selection === 'string' && /^([1-9]|[1-3]\d|40):[a-f0-9]{24}(,[a-f0-9]{24}){0,39}$/u.test(selection));
  const [count, list] = selection.split(':');
  const refs = list.split(',').sort();
  requireMatch(refs.length === Number(count) && new Set(refs).size === refs.length);
  const registry = buildPostRegistry(state);
  audit({ ...state, ...current }, registry);
  const protectedByCatalog = guard(current);
  requireMatch(visibility.version === 1 && Array.isArray(visibility.gone)
    && current.jobs.ids.every(id => Object.hasOwn(visibility.active, id)));
  const issues = [...current.shards.values()].flatMap(shard => shard.items);
  const sources = new Map();
  const posts = refs.map(ref => {
    const post = registry.byReference.get(ref);
    requireMatch(post && supported.has(post.channel) && localPostInfo(post).url);
    requireMatch(post.channel === 'bluesky' ? post.receipt.cid && post.receipt.uri
      : !post.receipt.uri && /^[1-9]\d{0,19}$/u.test(post.receipt.id));
    const { jobId } = post.receipt;
    const { sourceId } = registry.entries.get(jobId).item;
    const match = /^([A-Za-z0-9][\w-]*\/[\w][\w.-]*)#([1-9]\d{0,14})$/u.exec(sourceId);
    requireMatch(match);
    const repository = match[1];
    const number = Number(match[2]);
    const expected = sha256(JSON.stringify({ source: 'github-issue', repository, number }));
    requireMatch(jobId === 'gh_' + expected.slice(0, 24) && !protectedByCatalog(jobId)
      && !protectedByCatalog(sourceId.toLowerCase()) && !Object.hasOwn(visibility.active, jobId)
      && !Object.hasOwn(visibility.aliases, jobId) && !Object.values(visibility.aliases).includes(jobId)
      && visibility.gone.includes(sha256(jobId)));
    requireMatch(current.catalog.repositories.some(entry => entry.repository === repository)
      && current.status.items.some(entry => entry.repository === repository && ['healthy', 'no-openings'].includes(entry.state)));
    const matches = issues.filter(issue => issue.id === jobId || issue.sourceId.toLowerCase() === sourceId.toLowerCase());
    const issue = matches[0];
    requireMatch(matches.length === 1 && issue.sourceId === sourceId && issue.id === jobId
      && issue.repository === repository && issue.issueState === 'closed' && !issue.publicationHold
      && /^[a-f0-9]{64}$/u.test(issue.contentHash));
    sources.set(jobId, { repository, number, revision: issue.contentHash });
    return post;
  });
  // Bind the operator's sign-off to the native records, not just their short references.
  const rows = posts.map(({ channel, receipt }) => [channel, receipt.jobId, sources.get(receipt.jobId),
    receipt.uri || receipt.id, receipt.cid, receipt.url, receipt.status]);
  const confirmation = 'WITHDRAW_' + sha256(JSON.stringify(['closed-v1', rows]));
  return { posts, sources, confirmation };
}

export async function verifyClosedIssue({ repository, number }, read) {
  const path = repository + '/issues/' + number;
  const issue = await read(path);
  requireMatch(issue.state === 'closed' && !issue.pull_request && issue.number === number
    && issue.html_url?.toLowerCase() === 'https://github.com/' + path.toLowerCase()
    && issue.repository_url?.toLowerCase() === 'https://api.github.com/repos/' + repository.toLowerCase());
}

export async function inspectThreads(posts, env, transport) {
  const counts = {};
  for (const { channel, receipt } of posts) {
    if (channel !== 'threads') continue;
    const probe = readOnlyProbe(channel, receipt, transport);
    let reason;
    const status = await withdrawMeta(channel, receipt, {
      env, fetchImpl: probe.fetchImpl, onBlock: category => { reason = category; },
    });
    const key = reason ?? probe.outcome(status);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export async function reviewClosed({ selection, confirmation, apply = false, inventory, read,
  handlers = supported, report = writeReview }) {
  const plan = selectClosed(selection, inventory);
  const { posts, sources } = plan;
  if (apply || confirmation) requireMatch(confirmation === plan.confirmation);
  async function verifyHeads() {
    const [publisher, catalog] = await Promise.all([read(repo + '/branches/main'), read('openings-dev/data-pipeline/branches/main')]);
    requireMatch(publisher.commit.sha === inventory.publisherHead && catalog.commit.sha === inventory.catalogHead);
  }
  await verifyHeads();
  for (const issue of sources.values()) await verifyClosedIssue(issue, read);
  if (!apply) return { receipts: posts.length, jobs: sources.size, confirmation: plan.confirmation };

  // Recheck on each attempt, including retries. The provider still verifies ownership and the job link.
  const guarded = async (channel, receipt) => {
    await verifyHeads();
    await verifyClosedIssue(sources.get(receipt.jobId), read);
    return handlers.get(channel)(channel, receipt, {
      onBlock: category => console.log('Provider check:', category),
    });
  };
  const pending = [];
  const totals = await execute(posts, Object.fromEntries([...supported.keys()].map(c => [c, guarded])),
    undefined, (post, result) => {
      if (result !== 'deleted' && result !== 'absent') pending.push({ post, reason: result });
    });
  report(pending);
  return { totals, pending: pending.length };
}

async function main() {
  const [mode = '--preview', selection] = process.argv.slice(2);
  const env = process.env;
  if (!env.GITHUB_ACTIONS && !env.CI && mode === '--preview') {
    const plan = selectClosed(selection, closedInventory('../data-pipeline'));
    console.log(JSON.stringify({ receipts: plan.posts.length, jobs: plan.sources.size, confirmation: plan.confirmation }));
    return;
  }
  requireMatch(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === repo && env.GITHUB_REF === 'refs/heads/main'
    && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_RUN_ATTEMPT === '1'
    && ['--preview', '--apply', '--check-threads'].includes(mode) && env.GH_TOKEN);
  const inputs = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).inputs;
  const inventory = closedInventory();
  requireMatch(inventory.publisherHead === env.GITHUB_SHA);
  if (mode === '--check-threads') {
    requireMatch(!inputs.confirmation);
    const plan = selectClosed(inputs.selection, inventory);
    console.log('Threads checks:', JSON.stringify(await inspectThreads(plan.posts, env, fetch)));
    return;
  }
  const read = async path => {
    const response = await fetch('https://api.github.com/repos/' + path, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + env.GH_TOKEN, 'cache-control': 'no-cache' },
    });
    requireMatch(response.ok && !response.redirected);
    return response.json();
  };
  const result = await reviewClosed({ selection: inputs.selection, confirmation: inputs.confirmation,
    apply: mode === '--apply', inventory, read });
  console.log(JSON.stringify(result));
  if (result.pending) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.error('Verification failed. Review the selected receipts and current source state before a new dispatch.');
    process.exitCode = 1;
  });
}
