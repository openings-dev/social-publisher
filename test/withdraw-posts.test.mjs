import assert from 'node:assert/strict';
import test from 'node:test';

import { affectedSources, execute, plan } from '../src/cli/withdraw-posts.mjs';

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
  return { repository, items, totals: { opportunities: items.length } };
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

test('a verified removal from the same healthy board selects the published receipt only once', () => {
  const event = change();
  assert.deepEqual(plan(event), expected);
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
    assert.deepEqual(plan(event), []);
    event[phase].status.totals.errors = 1;
    assert.throws(() => plan(event));
  }
  const event = change();
  event.shards[0][1].totals.opportunities++;
  assert.throws(() => plan(event));
  assert.throws(() => plan({ ...change(), current: snapshot({ links: { [other]: fresh } }) }));
});

test('publisher push qualifies only when the row vanished in the push and stays absent and inactive', () => {
  const removedState = { before: state(), after: new Set() };
  const event = {
    state: state(false), before: snapshot(), after: snapshot(), current: snapshot(), removedState,
  };
  assert.deepEqual(plan(event), expected);
  assert.deepEqual(plan({ ...event, state: state() }), []);
  assert.deepEqual(plan({ ...event, removedState: { ...removedState, after: new Set([job]) } }), []);
  assert.deepEqual(plan({ ...event, current: snapshot({ links: { [source]: other } }) }), []);
});

test('retained prior versions and reconciled receipts are deduplicated by channel and provider ID', () => {
  const event = change();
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
  const posts = plan(change());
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
    const observed = await execute(plan(change()), { threads: async () => { calls++; return result; } }, async () => {});
    assert.deepEqual(observed, { threads: { [result]: 1 } });
    assert.equal(calls, result === 'retry' ? 2 : 1);
  }
  assert.deepEqual(await execute([], {}), {});
  await assert.rejects(execute(expected, { threads: async () => 'unknown' }));
});
