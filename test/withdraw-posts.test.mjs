import assert from 'node:assert/strict';
import test from 'node:test';

import { affectedSources, execute, plan, previousCatalog, selectBatch } from '../src/cli/withdraw-posts.mjs';

const repository = 'Example/Board';
const job = 'gh_' + 'a'.repeat(24);
const other = 'gh_' + 'b'.repeat(24);
const fresh = 'gh_' + 'c'.repeat(24);
const source = repository + '#1';
const receipt = { id: '41', status: 'published', url: 'https://example.invalid/41' };
const expected = [{ channel: 'threads', receipt: { ...receipt, jobId: job } }];

function state(published = true) {
  const entry = { jobId: job, sourceId: source, threads: { status: 'published', result: receipt } };
  return {
    intake: { schemaVersion: 3, removedJobs: [] },
    queue: { schemaVersion: 3, items: published ? [entry] : [] },
    publications: { schemaVersion: 3, jobs: published ? { [job]: { threads: receipt } } : {} },
  };
}

function snapshot({ open = false, excluded = false, links = {} } = {}) {
  const ids = open ? [job, other] : [other];
  return {
    manifest: { totals: { openOpportunities: ids.length, repositories: 1 } },
    status: { totals: { errors: 0 }, items: [{ repository, state: 'healthy' }] },
    jobs: { ids },
    aliases: { ids: {
      [other]: other, [repository + '#2']: other, ...(open && { [job]: job, [source]: job }), ...links,
    } },
    catalog: { repositories: [{ repository, excludedIssues: excluded ? [{ number: 1 }] : [] }] },
  };
}

function shard(...numbers) {
  const items = numbers.map(n => ({
    sourceId: repository + '#' + Math.abs(n),
    id: [null, job, other, fresh][Math.abs(n)],
    issueState: n < 0 ? 'closed' : 'open',
  }));
  return { repository, generatedAt: '2026-01-01T00:00:00Z', items, totals: { opportunities: items.length } };
}

function change() {
  return {
    state: state(), before: snapshot({ open: true }), after: snapshot(), current: snapshot(),
    shards: [[shard(1, 2), shard(2), shard(2)]],
  };
}

test('only newly added catalog exclusions still in effect qualify, even without a shard change', () => {
  const event = { ...change(), shards: [], after: snapshot({ excluded: true }), current: snapshot({ excluded: true }) };
  assert.deepEqual(affectedSources(event.before, event.after, event.current, [], false), new Set(['example/board#1']));
  assert.deepEqual(plan(event), expected);
  assert.deepEqual(plan({ ...event, before: snapshot({ excluded: true }) }), []);
  assert.deepEqual(plan({ ...event, current: snapshot() }), []);
});

function confirmedClose() {
  return { ...change(), shards: [[shard(1, 2), shard(-1, 2), shard(-1, 2)]], includeClosed: true };
}

test('a same-generation disappearance alone cannot distinguish a removal from a policy migration', () => {
  const event = change();
  assert.deepEqual(plan(event), []);
  assert.deepEqual(plan({ ...event, includeClosed: true }), []);
  assert.deepEqual(plan({ ...event, shards: [[shard(1, 2), shard(2), shard(1, 2)]] }), []);
});

test('a close is opt-in and must still be closed', () => {
  const event = { ...change(), shards: [[shard(1, 2), shard(-1, 2), shard(-1, 2)]] };
  assert.deepEqual(plan(event), []);
  assert.deepEqual(plan({ ...event, includeClosed: true }), expected);
  assert.deepEqual(plan({ ...event, includeClosed: true, shards: [[shard(1, 2), shard(-1, 2), shard(1, 2)]] }), []);
  assert.deepEqual(plan({ ...event, includeClosed: true, shards: [[shard(-1, 2), shard(-1, 2), shard(-1, 2)]] }), []);
});

test('a rolling feed, empty board, missing shard or old removedJobs entry is insufficient', () => {
  const event = change();
  event.state.intake.removedJobs = [job];
  for (const shards of [
    [[shard(1, 2), shard(2, 3), shard(2, 3)]],
    [[shard(1, 2), shard(), shard()]],
    [[shard(1, 2), shard(2), shard()]],
    [],
  ]) assert.deepEqual(plan({ ...event, shards }), []);
});

test('a live canonical ID, active source, or surviving sibling alias protects the job', () => {
  for (const live of [
    snapshot({ open: true }),
    snapshot({ links: { [job]: other } }),
    snapshot({ links: { [source.toLowerCase()]: other } }),
    snapshot({ links: { 'Another/Board#9': other } }),
  ]) {
    const before = snapshot({ open: true, links: { 'another/board#9': job } });
    assert.deepEqual(plan({ ...change(), before, current: live }), []);
    assert.deepEqual(plan({ ...change(), before, after: live }), []);
  }
});

test('failed crawls, unhealthy sources and malformed snapshots fail closed', () => {
  for (const phase of ['before', 'after', 'current']) {
    const event = change();
    event[phase].status.items[0].state = 'failed';
    assert.throws(() => plan(event));
    event[phase].status.totals.errors = 1;
    assert.throws(() => plan(event));
  }
  const event = change();
  event.shards[0][1].totals.opportunities++;
  assert.throws(() => plan(event));
  assert.throws(() => plan({ ...change(), current: snapshot({ links: { [other]: fresh } }) }));
});

test('publisher queue maintenance only qualifies with independently verified explicit exclusions', () => {
  const removedState = { before: state(), after: new Set() };
  const event = {
    state: state(false), before: snapshot(), after: snapshot(), current: snapshot({ excluded: true }), removedState,
  };
  assert.deepEqual(plan(event), expected);
  assert.deepEqual(plan({ ...event, current: snapshot() }), []);
  assert.deepEqual(plan({ ...event, current: snapshot(), includeClosed: true }), []);
  assert.deepEqual(plan({ ...event, state: state() }), []);
  assert.deepEqual(plan({ ...event, removedState: { ...removedState, after: new Set([job]) } }), []);
  assert.deepEqual(plan({ ...event, current: snapshot({ links: { [source]: other } }) }), []);
});

test('retained prior versions and reconciled receipts are deduplicated by channel and provider ID', () => {
  const event = confirmedClose();
  const previous = { id: '40', status: 'reconciled' };
  const revision = { threads: { previous, cleanup: 'retained', replacement: receipt } };
  Object.assign(event.state.publications.jobs[job], {
    metaMigration: { history: [revision], ...revision }, instagram: { ...previous },
  });
  const posts = plan(event);
  assert.deepEqual(posts.map(p => p.channel + ':' + p.receipt.id).sort(), ['instagram:40', 'threads:40', 'threads:41']);
  assert.ok(posts.every(p => p.receipt.jobId === job));
});

test('one remote post attributed to two jobs blocks the plan', () => {
  const event = change();
  event.state.queue.items.push({ ...event.state.queue.items[0], jobId: other, sourceId: repository + '#2' });
  assert.throws(() => plan(event));
});

test('execution retries only transient errors once and treats repeated absence as terminal', async () => {
  const posts = plan(confirmedClose());
  const calls = [];
  const waits = [];
  const handlers = { threads: async (channel, value) => {
    calls.push({ channel, receipt: value });
    return calls.length === 1 ? 'retry' : 'absent';
  } };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await execute(posts, handlers, ms => waits.push(ms)), { threads: { absent: 1 } });
  }
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(calls, [...expected, ...expected, ...expected]);
});

test('execution bounds persistent retries and keeps unsupported and blocked results distinct', async () => {
  for (const result of ['retry', 'deleted', 'blocked', 'unsupported']) {
    let calls = 0;
    const observed = await execute(plan(confirmedClose()), { threads: async () => { calls++; return result; } }, async () => {});
    assert.deepEqual(observed, { threads: { [result]: 1 } });
    assert.equal(calls, result === 'retry' ? 2 : 1);
  }
  assert.deepEqual(await execute([], {}), {});
  await assert.rejects(execute(expected, { threads: async () => 'unknown' }));
});

test('only trust a cursor for the current mode, and initialize a missing one at the tip', () => {
  const tip = 'a'.repeat(40);
  const before = 'b'.repeat(40);
  assert.equal(previousCatalog('', 'removed', tip), tip);
  assert.equal(previousCatalog('catalog-cursor-v1-preview-' + before, '', tip), before);
  assert.equal(previousCatalog('catalog-cursor-v1-removed-' + before, 'removed', tip), before);
  assert.throws(() => previousCatalog('catalog-cursor-v1-preview-' + before, 'removed', tip));
  assert.throws(() => previousCatalog('catalog-cursor-v1-removed-main', 'removed', tip));
});

test('a refreshed rolling window losing a job without a new issue is ambiguous', () => {
  const event = change();
  event.shards[0][1].generatedAt = '2026-01-02T00:00:00Z';
  assert.deepEqual(plan(event), []);
  delete event.shards[0][0].generatedAt;
  assert.deepEqual(plan(event), []);
});

test('a healthy final issue can close on a board with no openings left', () => {
  const event = change();
  event.after.status.items[0].state = event.current.status.items[0].state = 'no-openings';
  assert.deepEqual(plan(event), []);
  event.shards = [[shard(1), shard(-1), shard(-1)]];
  assert.deepEqual(plan({ ...event, includeClosed: true }), expected);
  assert.deepEqual(plan(event), []);
});

test('a catalog exclusion followed by a later index update is honored only after deactivation', () => {
  const first = snapshot({ open: true, excluded: true });
  const second = snapshot({ excluded: true });
  assert.deepEqual(plan({ state: state(), before: snapshot({ open: true }), after: first, current: first }), []);
  assert.deepEqual(plan({ state: state(), before: first, after: second, current: second }), expected);
  assert.deepEqual(plan({ state: state(), before: second, after: second, current: second }), []);
});

test('refuse malformed previous aliases before comparing sibling records', () => {
  const event = change();
  delete event.before.aliases.ids[job];
  assert.throws(() => plan(event));
});

test('holds and changing IDs protect even a matching prior publication', () => {
  for (let i = 0; i < 3; i++) {
    const event = confirmedClose();
    event.shards[0][i].items[0].publicationHold = true;
    assert.deepEqual(plan(event), []);
  }
  const changed = confirmedClose();
  changed.shards[0][1].items[0].id = fresh;
  assert.deepEqual(plan(changed), []);
  const current = { ...snapshot({ excluded: true }), holds: new Set([source.toLowerCase()]) };
  assert.deepEqual(plan({ ...change(), after: snapshot({ excluded: true }), current }), []);
  const sibling = confirmedClose();
  sibling.before.aliases.ids['Another/Board#10'] = job;
  sibling.current.holds = new Set(['another/board#10']);
  assert.deepEqual(plan(sibling), []);
});

test('scheduled batches continue by stable job hash, preserving all receipts and skipping reopened jobs', () => {
  const jobs = Array.from({ length: 12 }, (_, i) => 'gh_' + String(i).padStart(24, '0'));
  const posts = jobs.flatMap(jobId => ['instagram', 'threads'].map(channel => ({ channel, receipt: { jobId } })));
  const first = selectBatch(posts);
  const second = selectBatch([...posts].reverse(), first.resumeAfter);
  const last = selectBatch(posts, second.resumeAfter);
  assert.equal(first.posts.length, 10);
  assert.equal(second.posts.length, 10);
  assert.equal(last.posts.length, 4);
  assert.equal(last.resumeAfter, null);
  assert.equal(new Set([...first.posts, ...second.posts, ...last.posts]).size, posts.length);
  const reopened = second.posts[0].receipt.jobId;
  const resume = selectBatch(posts.filter(p => p.receipt.jobId !== reopened), first.resumeAfter);
  assert.ok(!resume.posts.some(p => p.receipt.jobId === reopened));
  const before = 'a'.repeat(40);
  const after = 'b'.repeat(40);
  const prefix = 'catalog-cursor-v1-closed-' + before + '.' + after + '.';
  assert.equal(previousCatalog(prefix + first.resumeAfter, 'closed', after), before);
  assert.throws(() => previousCatalog(prefix + 'not-a-digest', 'closed', after));
  assert.throws(() => previousCatalog(prefix + first.resumeAfter, 'removed', after));
});

test('Instagram, Stories and X always go to manual review, even if credentials are configured', async () => {
  const posts = ['instagram', 'instagramStory', 'twitter'].map(channel => ({ channel, receipt: { jobId: job } }));
  const reviews = [];
  const result = await execute(posts, undefined, undefined, (post, reason) => reviews.push([post, reason]));
  assert.deepEqual(result, { instagram: { unsupported: 1 }, instagramStory: { unsupported: 1 }, twitter: { unsupported: 1 } });
  assert.deepEqual(reviews, posts.map(post => [post, 'unsupported']));
});
