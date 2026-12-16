import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { cleanupCompletedR2Media, validateR2CleanupState } from '../modules/publishing/openings-r2-cleanup.mjs';

export async function runR2Cleanup({ args = process.argv.slice(2), env = process.env,
  log = console.log, dependencies = {} } = {}) {
  let stateDirectory = 'state';
  let apply = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--apply' && !apply) apply = true;
    else if (args[index] === '--state' && args[index + 1] && !args[index + 1].startsWith('--')) stateDirectory = args[++index];
    else throw new Error('Invalid R2 cleanup arguments');
  }
  const queueState = JSON.parse(await readFile(resolve(stateDirectory, 'queue.json'), 'utf8'));
  const statePath = resolve(stateDirectory, 'r2-cleanup.json');
  let cleanupState;
  try { cleanupState = JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    cleanupState = { schemaVersion: 1, deleted: {} };
  }
  validateR2CleanupState(cleanupState);
  let config = { publicOrigin: 'https://media.openings.dev' };
  let storage;
  if (apply) {
    if (env.OPENINGS_R2_ENABLED !== 'true') throw new Error('R2 cleanup is disabled');
    if (env.GITHUB_ACTIONS && (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== 'openings-dev/social-publisher'
      || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_RUN_ATTEMPT !== '1')) {
      throw new Error('R2 cleanup requires a new manual dispatch on main');
    }
    if (dependencies.storage) { config = dependencies.config; storage = dependencies.storage; }
    else {
      const { createOpeningsR2Client, readOpeningsR2Config } = await import('../modules/publishing/openings-r2-store.mjs');
      const { DeleteObjectCommand, HeadObjectCommand } = await import('@aws-sdk/client-s3');
      config = readOpeningsR2Config(env);
      const client = createOpeningsR2Client(config);
      storage = {
        head: (Key) => client.send(new HeadObjectCommand({ Bucket: config.bucket, Key })),
        remove: (Key) => client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key })),
      };
    }
  }
  const checkpoint = async (state) => {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(`${statePath}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
    await rename(`${statePath}.tmp`, statePath);
  };
  const result = await cleanupCompletedR2Media({ queueState, cleanupState, config, storage,
    checkpoint, apply, confirmation: env.R2_CLEANUP_CONFIRMATION, now: dependencies.now ?? new Date() });
  log(JSON.stringify(result.summary));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runR2Cleanup().catch(() => {
    console.error('R2 cleanup failed. Preserved completed receipts; no publication was attempted.');
    process.exitCode = 1;
  });
}
