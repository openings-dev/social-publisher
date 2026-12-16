import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { receipts } from './audit-post-coverage.mjs';
import { BLUESKY_SERVICE_URL, LINKEDIN_API_ORIGIN, MASTODON_BASE_URL, THREADS_API_URL } from '../config/constants.mjs';
import { withdrawBuffer } from '../modules/publishing/withdraw-buffer.mjs';
import { withdrawDirect } from '../modules/publishing/withdraw-direct.mjs';
import { withdrawMeta } from '../modules/publishing/withdraw-meta.mjs';

const providers = {
  bluesky: withdrawDirect, mastodon: withdrawDirect, threads: withdrawMeta,
  instagram: withdrawMeta, linkedin: withdrawBuffer,
};
const origins = {
  bluesky: [BLUESKY_SERVICE_URL],
  mastodon: [MASTODON_BASE_URL],
  threads: [new URL(THREADS_API_URL).origin, 'https://graph.threads.com'],
  instagram: ['https://graph.facebook.com'],
  linkedin: [LINKEDIN_API_ORIGIN],
};
const xrpc = `${BLUESKY_SERVICE_URL}/xrpc/com.atproto.`;

function latestReceipts(queue, publications) {
  const latest = new Map();
  for (const item of queue.items) {
    const entry = publications.jobs[item.jobId];
    const posts = receipts(item, entry);
    for (const channel of Object.keys(providers)) {
      const stage = item[channel];
      const current = stage?.status === 'published' ? stage.result : entry?.[channel];
      const id = channel === 'bluesky' ? current?.uri : current?.id;
      const post = posts.get(`${channel}:${id}`);
      if (!post?.receipt.url) continue;
      const time = Date.parse(stage?.updatedAt ?? entry?.completedAt ?? item.publicationCreatedAt);
      if (Number.isFinite(time) && (!latest.has(channel) || time > latest.get(channel).time)) {
        latest.set(channel, { time, receipt: post.receipt });
      }
    }
  }
  return latest;
}

function sameRecord(read, body, receipt) {
  if (read?.pathname !== '/xrpc/com.atproto.repo.getRecord') return false;
  const target = JSON.parse(body);
  return ['repo', 'collection', 'rkey'].every(key => target[key] === read.searchParams.get(key))
    && `at://${target.repo}/${target.collection}/${target.rkey}` === receipt.uri
    && target.swapRecord === receipt.cid;
}

function matchesPost(channel, url, receipt) {
  if (channel === 'linkedin') {
    const urn = receipt.url?.match(/\/(urn:li:(?:share|ugcPost):\d+)\/?$/u)?.[1];
    return Boolean(urn) && url.pathname === '/rest/posts/' + encodeURIComponent(urn);
  }
  if (channel === 'mastodon') return url.pathname === '/api/v1/statuses/' + receipt.id;
  return url.pathname.endsWith('/' + receipt.id);
}

// Stop at the existing handler's write boundary. This verifies the read and ownership
// checks only. No provider response to a deletion is requested or fabricated.
export function readOnlyProbe(channel, receipt, transport) {
  let lastRead;
  let stopped;
  function stop(outcome) {
    stopped = outcome;
    throw new Error('Read-only publication check stopped');
  }
  async function fetchImpl(input, options = {}) {
    if (stopped) return stop('blocked');
    const url = new URL(input);
    const { method, headers, body, signal } = options;
    if (url.protocol !== 'https:' || !origins[channel]?.includes(url.origin) || url.username || url.password || url.hash
      || options.redirect !== 'error') return stop('blocked');

    if (method === 'DELETE' && channel !== 'bluesky' && lastRead && matchesPost(channel, url, receipt)
      && url.href === lastRead.origin + lastRead.pathname) return stop('verified');
    if (method === 'POST' && channel === 'bluesky' && url.href === xrpc + 'repo.deleteRecord') {
      return stop(sameRecord(lastRead, body, receipt) ? 'verified' : 'blocked');
    }

    const login = channel === 'bluesky' && method === 'POST' && url.href === xrpc + 'server.createSession';
    if (!login && (method !== 'GET' || body != null)) return stop('blocked');
    for (const key of url.searchParams.keys()) {
      if (!['fields', 'viewContext', 'repo', 'collection', 'rkey'].includes(key)) return stop('blocked');
    }
    const outgoing = new Headers(headers);
    for (const key of outgoing.keys()) {
      if (!['accept', 'authorization', 'content-type', 'linkedin-version', 'x-restli-protocol-version'].includes(key)) {
        return stop('blocked');
      }
    }
    const response = await transport(url.href, {
      method: login ? 'POST' : 'GET', headers: outgoing, redirect: 'error', signal,
      ...(login && { body }),
    });
    if (response.redirected) return stop('blocked');
    lastRead = !login && response.status === 200 ? url : undefined;
    return response;
  }
  function outcome(result) {
    if (stopped) return stopped;
    return ['blocked', 'absent', 'unsupported', 'retry'].includes(result) ? result : 'blocked';
  }
  return { fetchImpl, outcome };
}

export async function checkPublicationAccess({ queue, publications, env = {}, fetchImpl }) {
  const latest = latestReceipts(queue, publications);
  const channels = {};
  for (const [channel, handler] of Object.entries(providers)) {
    const receipt = latest.get(channel)?.receipt;
    if (!receipt) {
      channels[channel] = 'no_receipt';
      continue;
    }
    const probe = readOnlyProbe(channel, receipt, fetchImpl);
    try {
      const result = await handler(channel, receipt, { env, fetchImpl: probe.fetchImpl });
      channels[channel] = probe.outcome(result);
    } catch {
      channels[channel] = probe.outcome('blocked');
    }
  }
  return { verified: Object.values(channels).filter(value => value === 'verified').length, channels };
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main'
    || process.env.GITHUB_REPOSITORY !== 'openings-dev/social-publisher') {
    throw new Error('Unexpected publication check context');
  }
  const load = async name => JSON.parse(await readFile(`state/${name}.json`, 'utf8'));
  const [queue, publications] = await Promise.all([load('queue'), load('publications')]);
  const result = await checkPublicationAccess({ queue, publications, env: process.env, fetchImpl: globalThis.fetch });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Publication access check unavailable');
    process.exitCode = 1;
  });
}
