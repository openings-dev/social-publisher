import { appendFileSync } from 'node:fs';
import { postReference } from './withdraw-registry.mjs';

// Read-only candidates, never passed to the provider handlers. Absence and
// suspension are intentionally not interpreted as an instruction to delete.
export function reviewInventory(registry, aliases, issues, excluded = new Set()) {
  const links = new Map(Object.entries(aliases.ids).map(([k, id]) => [k.toLowerCase(), id]));
  const totals = { jobs: 0, receipts: registry.byIdentity.size, permalinks: registry.byUrl.size,
    legacy: 0, edited: 0, held: 0, changedId: 0, excluded: 0, closed: 0, missingPermalink: 0 };
  const pending = [];
  for (const { item, posts } of registry.entries.values()) {
    if (!posts.size) continue;
    totals.jobs++;
    const key = item.sourceId.toLowerCase();
    const issue = issues.get(key);
    const active = links.get(key) || links.get(item.jobId);
    const legacy = item.indexPolicyVersion !== 1;
    let reason;
    if (issue?.publicationHold === true) reason = 'held';
    else if (active && (active !== item.jobId || (issue && issue.id !== item.jobId))) reason = 'changedId';
    else if (!active && excluded.has(key)) reason = 'excluded';
    else if (!active && issue?.issueState === 'closed') reason = 'closed';
    else if (active && issue?.issueState === 'open' && issue.contentHash !== item.contentHash) reason = 'edited';

    for (const post of posts.values()) {
      if (legacy) totals.legacy++;
      if (!post.receipt.url) totals.missingPermalink++;
      if (reason) totals[reason]++;
      const review = reason || (!post.receipt.url && 'missingPermalink') || (legacy && 'legacy');
      if (review) pending.push({ post, reason: review });
    }
  }
  return { totals, pending };
}

// The workflow is public. A short hash can be resolved locally against the
// existing checkpoints without putting job IDs, URLs or provider payloads in CI.
export function writeReview(rows, summary = process.env.GITHUB_STEP_SUMMARY) {
  if (!rows.length || !summary) return;
  const lines = ['### Publications requiring review', '',
    'Resolve a reference locally with `node src/cli/audit-post-coverage.mjs --lookup REF`.', '',
    '| Channel | Reference | Reason |', '| --- | --- | --- |'];
  for (const { post, reason } of rows) {
    lines.push('| ' + post.channel + ' | ' + postReference(post) + ' | ' + reason + ' |');
  }
  appendFileSync(summary, lines.join('\n') + '\n\n');
}
