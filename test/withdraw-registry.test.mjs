import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildPostRegistry, lookup, postReference } from '../src/modules/publishing/withdraw-registry.mjs';
import { reviewInventory, writeReview } from '../src/modules/publishing/withdraw-review.mjs';

const first = 'gh_' + 'a'.repeat(24);
const second = 'gh_' + 'b'.repeat(24);
const other = 'gh_' + 'c'.repeat(24);
const source = 'Org/Jobs#10';
const aliases = { ids: { [source]: first, [first]: first, [second]: first, 'Other/Jobs#2': first } };
const link = 'https://www.instagram.com/reel/Abc_xyz/';
const receipt = { status: 'published', id: '12', url: link };
const contentHash = 'a'.repeat(64);
const fixture = () => ({
  queue: { items: [
    { jobId: first, sourceId: source, contentHash, indexPolicyVersion: 1,
      instagram: { status: 'published', result: receipt },
      twitter: { status: 'published', result: { status: 'published', id: '13', url: 'https://twitter.com/OpeningsDev/status/14' } } },
    { jobId: second, sourceId: 'Other/Jobs#2', contentHash },
  ] },
  publications: { jobs: {
    [first]: { instagram: receipt },
    [second]: { threads: { status: 'published', id: '15', url: 'https://threads.com/@openingshq/post/Abc' } },
  } },
});

test('indexes partial and completed records once, including related sources and reverse permalinks', () => {
  const registry = buildPostRegistry(fixture());
  assert.equal(registry.byIdentity.size, 3);
  assert.equal(registry.byUrl.size, 3);
  for (const query of [first, second, source, 'https://openings.dev/jobs/' + first,
    'https://github.com/Org/jobs/issues/10', 'other/jobs#2']) {
    const items = lookup(registry, aliases, query);
    assert.equal(items.length, 3);
    assert.deepEqual(new Set(items.map(i => i.jobId)), new Set([first, second]));
  }
  const [hit] = lookup(registry, aliases, link + '?utm_source=untrusted');
  assert.equal(hit.jobId, first);
  assert.equal(hit.channel, 'instagram');
  assert.equal(hit.providerId, '12');
  assert.equal(hit.url, 'https://instagram.com/reel/Abc_xyz');
  assert.deepEqual(lookup(registry, aliases, hit.ref), [hit]);
  assert.deepEqual(lookup(registry, aliases, 'instagram:12'), [hit]);
  assert.equal(lookup(registry, aliases, 'https://x.com/OpeningsDev/status/14')[0].providerId, '13');
  assert.equal(lookup(registry, aliases, 'https://www.threads.net/@openingshq/post/Abc')[0].jobId, second);
  for (const unknown of [other, 'https://evil.example/' + first, link.toLowerCase(), 'not-a-post']) {
    assert.deepEqual(lookup(registry, aliases, unknown), []);
  }
});

test('does not display arbitrary URLs or provider payloads and refuses identity conflicts', () => {
  const state = fixture();
  const subject = state.publications.jobs[second].threads;
  subject.url = 'https://threads.com.evil.example/@openingshq/post/Abc';
  subject.token = 'private-value';
  const result = lookup(buildPostRegistry(state), { ids: {} }, second);
  assert.equal(result[0].url, null);
  assert.doesNotMatch(JSON.stringify(result), /evil|private-value/u);
  for (const patch of [
    { instagram: { ...receipt, id: '33' } },
    { instagram: { ...receipt, canonicalUrl: 'https://openings.dev/jobs/' + first } },
    { instagram: { ...receipt, jobId: first } },
  ]) {
    const ambiguous = fixture();
    ambiguous.publications.jobs[second] = patch;
    assert.throws(() => buildPostRegistry(ambiguous));
  }
});

test('legacy, hold and edited notices are separate from destructive plans, without provider data in CI', t => {
  const dir = mkdtempSync(join(tmpdir(), 'post-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary');
  const registry = buildPostRegistry(fixture());
  const issues = new Map([[source.toLowerCase(), { issueState: 'open', id: first, contentHash: 'b'.repeat(64) }],
    ['other/jobs#2', { issueState: 'open', id: second, publicationHold: true }]]);
  const review = reviewInventory(registry, aliases, issues);
  assert.equal(review.totals.edited, 2);
  assert.equal(review.totals.held, 1);
  assert.equal(review.totals.legacy, 1);
  writeReview(review.pending, summary);
  const content = readFileSync(summary, 'utf8');
  assert.doesNotMatch(content, /gh_|https:|Abc|@openingshq|[Oo]rg\/|private-value/u);
  for (const { post } of review.pending) {
    const ref = postReference(post);
    assert.ok(content.includes(ref));
    assert.equal(lookup(registry, aliases, ref)[0].channel, post.channel);
  }
  issues.get(source.toLowerCase()).contentHash = contentHash;
  assert.equal(reviewInventory(registry, aliases, issues).totals.edited, 0);
  issues.clear();
  assert.equal(reviewInventory(registry, aliases, issues).totals.changedId, 1);
  assert.equal(reviewInventory(registry, { ids: {} }, issues, new Set([source.toLowerCase()])).totals.excluded, 2);
});
