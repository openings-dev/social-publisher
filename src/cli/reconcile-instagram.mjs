import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSnapshot } from '../modules/data/load-snapshot.mjs';
import { resolveGitCommit } from '../modules/data/git-json.mjs';
import { collectInstagramHistory, heldInstagramItems, reconcileInstagramHolds } from '../modules/publishing/instagram-reconciliation.mjs';
import { loadStateFile } from '../modules/state/load-state.mjs';
import { saveStateFile } from '../modules/state/save-state.mjs';
import { migrateQueueState, migratePublicationsState, validateQueueState, validatePublicationsState,
  assertNoSensitiveKeys } from '../modules/state/state-model.mjs';

export async function runReconciliation({ dataRepositoryPath, stateDirectory, outputPath, apply = false,
  confirmation, expectedPlanDigest, env = process.env, now = new Date().toISOString(), dependencies = {} }) {
  if (typeof apply !== 'boolean' || (apply && (confirmation !== 'RECONCILE_HELD_INSTAGRAM'
    || !/^[a-f0-9]{64}$/u.test(expectedPlanDigest ?? '')))) throw new Error('Invalid reconciliation apply gate');
  const queuePath = resolve(stateDirectory, 'queue.json'), publicationsPath = resolve(stateDirectory, 'publications.json');
  const root = resolve(stateDirectory), output = resolve(outputPath);
  if (output === root || output.startsWith(root + sep)) {
    throw new Error('Preview output must be outside tracked state');
  }
  const queueState = await loadStateFile(queuePath, validateQueueState, migrateQueueState);
  const publicationsState = await loadStateFile(publicationsPath, validatePublicationsState, migratePublicationsState);
  if (heldInstagramItems(queueState).length === 0) {
    const report = { schemaVersion: 1, outcome: 'already_reconciled', counts: { total: 0, unresolved: 0 } };
    await saveStateFile(outputPath, report, assertNoSensitiveKeys);
    return report;
  }
  const commit = await (dependencies.resolveGitCommit ?? resolveGitCommit)(dataRepositoryPath, 'HEAD');
  const snapshot = await (dependencies.loadSnapshot ?? loadSnapshot)(dataRepositoryPath, commit);
  const age = Date.parse(now) - Date.parse(snapshot.generatedAt);
  if (!(snapshot.jobsById instanceof Map) || snapshot.jobsById.size === 0
    || !Number.isFinite(age) || age < -300_000 || age > 24 * 60 * 60 * 1000) {
    throw new Error('Empty or stale source snapshot cannot close held jobs');
  }
  const history = await (dependencies.collectHistory ?? collectInstagramHistory)({ env });
  const result = reconcileInstagramHolds({ queueState, publicationsState, history, now,
    openJobIds: new Set(snapshot.jobsById.keys()), sourceDataHash: snapshot.dataHash });
  const report = { ...result.report, sourceCommit: commit, outcome: apply ? 'applied' : 'preview' };
  if (apply && (report.counts.unresolved > 0 || report.planDigest !== expectedPlanDigest)) {
    throw new Error('Reconciliation evidence changed or still requires review');
  }
  await saveStateFile(outputPath, report, assertNoSensitiveKeys);
  if (apply) {
    await saveStateFile(queuePath, result.queueState, validateQueueState);
    await saveStateFile(publicationsPath, result.publicationsState, validatePublicationsState);
    await saveStateFile(resolve(stateDirectory, 'instagram-reconciliation.json'), report, assertNoSensitiveKeys);
  }
  return report;
}

function argumentsFor(values) {
  const args = {};
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index], value = values[index + 1];
    if (!['--data','--state','--output','--apply','--expect'].includes(key) || !value || value.startsWith('--')
      || Object.hasOwn(args,key)) throw new Error('Invalid reconciliation arguments');
    args[key] = value;
  }
  if (!args['--data'] || !args['--state'] || !args['--output']) throw new Error('Missing reconciliation paths');
  return { dataRepositoryPath: resolve(args['--data']), stateDirectory: resolve(args['--state']),
    outputPath: resolve(args['--output']), apply: Object.hasOwn(args,'--apply'), confirmation: args['--apply'],
    expectedPlanDigest: args['--expect'] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = await runReconciliation(argumentsFor(process.argv.slice(2)));
    console.log(JSON.stringify(report));
  } catch (error) {
    const code = /^[a-z_]{1,64}$/u.test(error?.code ?? '') ? error.code : 'validation';
    console.error(`Instagram reconciliation blocked: ${code}`);
    process.exitCode = 1;
  }
}
