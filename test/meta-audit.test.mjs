import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { auditMeta } from '../src/cli/audit-meta.mjs';
import { buildRuntimeMetadata } from '../src/cli/mask-workflow-runtime.mjs';

const env = { INSTAGRAM_AUTO_PUBLISH: 'true', THREADS_AUTO_PUBLISH: 'true',
  INSTAGRAM_ACCESS_TOKEN: 'private-instagram', THREADS_ACCESS_TOKEN: 'private-threads',
  INSTAGRAM_USER_ID: '123', META_GRAPH_VERSION: 'v23.0' };

test('provider audit performs only GET requests and reports safe authentication diagnostics', async () => {
  const calls = [];
  const result = await auditMeta({ env, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ error: { code: 190, error_subcode: 463,
      message: 'private-instagram private-threads credential must never appear', fbtrace_id: 'private-trace' } }), { status: 400 });
  } });
  assert.equal(result.outcome, 'blocked');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ url, options }) => options.method === 'GET' && !url.searchParams.has('access_token')));
  assert.ok(result.checks.every(check => check.outcome === 'authentication' && check.providerSubcode === 463));
  assert.doesNotMatch(JSON.stringify(result), /private-/u);
});

test('audit validates credential destinations, handles disabled providers and distinguishes healthy responses', async () => {
  let calls = 0;
  const fetchImpl = async (url) => { calls++; return Response.json(url.pathname.endsWith('/me') || url.pathname.endsWith('/123') ? { id: '123' } : { data: [] }); };
  assert.equal((await auditMeta({ env, fetchImpl })).outcome, 'healthy');
  assert.equal(calls, 4);
  const blocked = await auditMeta({ env: { ...env, INSTAGRAM_API_ORIGIN: 'https://attacker.example', THREADS_API_URL: 'https://attacker.example/v1.0' }, fetchImpl });
  assert.equal(calls, 4);
  assert.ok(blocked.checks.every(check => check.outcome === 'configuration'));
  assert.equal((await auditMeta({ env: {}, fetchImpl })).outcome, 'healthy');
  assert.equal(calls, 4);
});

test('manual audit is admitted by runtime metadata and cannot enter scheduled preflight', async () => {
  assert.equal(buildRuntimeMetadata({ kind: 'social', eventName: 'workflow_dispatch', event: { inputs: { mode: 'audit' } }, runId: '1', runAttempt: '1' }).RUN_MODE, 'audit');
  const workflow = await readFile(new URL('../.github/workflows/publish-social.yml', import.meta.url), 'utf8');
  assert.match(workflow, /Decide whether scheduled work exists\n        if: env.RUN_MODE != 'audit'/u);
  assert.match(workflow, /Audit Meta credentials and read access without publishing\n        if: env.RUN_MODE == 'audit'/u);
});

test('partial publication and outstanding review fail Actions only after durable checkpoints', async () => {
  const workflow = await readFile(new URL('../.github/workflows/publish-social.yml', import.meta.url), 'utf8');
  const gate = workflow.slice(workflow.indexOf('      - name: Fail after preserving a blocked media publication'));
  for (const outcome of ['bridge_retryable', 'partial', 'review_required']) {
    assert.ok(gate.includes(`steps.publication.outputs.outcome == '${outcome}'`));
  }
  assert.ok(gate.includes("steps.preflight.outputs.reason == 'review_required'"));
  assert.ok(workflow.indexOf('Commit and push publication or reset state') < workflow.indexOf('Fail after preserving a blocked media publication'));
  assert.match(gate, /exit 1/u);
});
