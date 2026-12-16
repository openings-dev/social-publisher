import { BLUESKY_SERVICE_URL, MASTODON_BASE_URL, REQUEST_TIMEOUT_MS } from '../../config/constants.mjs';
import { buildCanonicalJobUrl, isValidJobId } from '../../shared/job-id.mjs';
import { sha256 } from '../../shared/hash.mjs';

const COLLECTION = 'app.bsky.feed.post';
const BLUESKY_HANDLE = 'openingshq.bsky.social';
const MASTODON_USERNAME = 'openingshq';
const XRPC = `${BLUESKY_SERVICE_URL}/xrpc`;
const sessions = new WeakMap();

function trustedOrigin(configured, expected) {
  return !configured || configured === expected || configured === `${expected}/`;
}

function credential(value) {
  return typeof value === 'string' && value.length > 0 && !/[\s\p{Cc}]/u.test(value);
}

// Authentication failures and missing API routes are never proof that a post is gone.
async function request(fetchImpl, url, { method = 'GET', token, body, target = false } = {}) {
  const response = await fetchImpl(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const { status } = response;
  if (response.redirected) return { outcome: 'blocked' };
  if (target && status === 404) return { outcome: 'absent' };
  if (status === 408 || status === 425 || status === 429 || status >= 500) return { outcome: 'retry' };
  if (target && status === 400 && url.startsWith(`${XRPC}/`)) {
    const error = await response.json().catch(() => null);
    if (error?.error === 'RecordNotFound') return { outcome: 'absent' };
  }
  if (status !== 200) return { outcome: 'blocked' };
  return { data: await response.json() };
}

async function blueskySession(fetchImpl, identifier, password) {
  // One intake event can retire multiple records. Reuse a short-lived session only in this process.
  const key = sha256(JSON.stringify([identifier, password]));
  const cached = sessions.get(fetchImpl);
  if (cached?.key === key && cached.until > Date.now()) return cached.session;
  const session = await request(fetchImpl, `${XRPC}/com.atproto.server.createSession`, {
    method: 'POST', body: { identifier, password },
  });
  if (session.outcome) return session;
  const { did, handle, accessJwt } = session.data ?? {};
  if (handle !== BLUESKY_HANDLE || !credential(accessJwt)) return { outcome: 'blocked' };
  const result = { did, token: accessJwt };
  sessions.set(fetchImpl, { key, until: Date.now() + 300_000, session: result });
  return result;
}

async function withdrawBluesky({ uri, cid, url, jobId }, env, fetchImpl) {
  const identifier = env.BLUESKY_IDENTIFIER;
  const password = env.BLUESKY_APP_PASSWORD;
  const match = typeof uri === 'string' && /^at:\/\/(did:plc:[a-z2-7]{24})\/app\.bsky\.feed\.post\/([2-7a-z]{13})$/u.exec(uri);
  if (!match || typeof cid !== 'string' || !/^bafy[a-z2-7]{55}$/u.test(cid)
    || url !== `https://bsky.app/profile/${BLUESKY_HANDLE}/post/${match[2]}`
    || !trustedOrigin(env.BLUESKY_SERVICE_URL, BLUESKY_SERVICE_URL)
    || !credential(identifier) || !credential(password)) return 'blocked';

  const session = await blueskySession(fetchImpl, identifier, password);
  if (session.outcome) return session.outcome;
  if (session.did !== match[1]) return 'blocked';
  const target = { repo: match[1], collection: COLLECTION, rkey: match[2] };
  const options = { token: session.token, target: true };
  const record = await request(fetchImpl, `${XRPC}/com.atproto.repo.getRecord?${new URLSearchParams(target)}`, options);
  if (record.outcome) return record.outcome;
  if (record.data?.uri !== uri || record.data.cid !== cid
    || record.data.value?.embed?.external?.uri !== buildCanonicalJobUrl(jobId)) return 'blocked';

  // Compare-and-swap prevents deleting a record changed between the read and the write.
  const result = await request(fetchImpl, `${XRPC}/com.atproto.repo.deleteRecord`, {
    ...options, method: 'POST', body: { ...target, swapRecord: cid },
  });
  if (result.outcome) return result.outcome;
  return result.data && typeof result.data === 'object' && !Array.isArray(result.data) && !result.data.error
    ? 'deleted' : 'retry';
}

function linksToJob(status, canonical) {
  if (status.card?.url === canonical) return true;
  if (typeof status.content !== 'string') return false;
  return Array.from(status.content.matchAll(/<a\b[^>]*\shref=(["'])(.*?)\1/giu))
    .some(match => match[2] === canonical);
}

async function withdrawMastodon({ id, url, jobId }, env, fetchImpl) {
  const token = env.MASTODON_ACCESS_TOKEN;
  if (!credential(token) || !trustedOrigin(env.MASTODON_BASE_URL, MASTODON_BASE_URL)
    || typeof id !== 'string' || !/^[1-9]\d{0,19}$/u.test(id)
    || url !== `${MASTODON_BASE_URL}/@${MASTODON_USERNAME}/${id}`) return 'blocked';

  const account = await request(fetchImpl, `${MASTODON_BASE_URL}/api/v1/accounts/verify_credentials`, { token });
  if (account.outcome) return account.outcome;
  if (!account.data?.id || account.data.acct !== MASTODON_USERNAME) return 'blocked';
  const endpoint = `${MASTODON_BASE_URL}/api/v1/statuses/${id}`;
  const options = { token, target: true };
  const post = await request(fetchImpl, endpoint, options);
  if (post.outcome) return post.outcome;
  if (post.data?.id !== id || post.data.url !== url || post.data.account?.id !== account.data.id
    || post.data.reblog || !linksToJob(post.data, buildCanonicalJobUrl(jobId))) return 'blocked';

  const result = await request(fetchImpl, endpoint, { ...options, method: 'DELETE' });
  if (result.outcome) return result.outcome;
  return result.data?.id === id ? 'deleted' : 'retry';
}

export async function withdrawDirect(channel, receipt, { env = process.env, fetchImpl = fetch } = {}) {
  if (channel !== 'bluesky' && channel !== 'mastodon') return 'unsupported';
  if (!isValidJobId(receipt?.jobId)
    || (receipt.status !== undefined && !['published', 'reconciled'].includes(receipt.status))) return 'blocked';
  try {
    return channel === 'bluesky'
      ? await withdrawBluesky(receipt, env, fetchImpl)
      : await withdrawMastodon(receipt, env, fetchImpl);
  } catch {
    // Network and response errors can contain provider payloads. Never pass them to callers or logs.
    return 'retry';
  }
}
