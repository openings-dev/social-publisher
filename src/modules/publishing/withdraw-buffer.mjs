import { LINKEDIN_API_ORIGIN, REQUEST_TIMEOUT_MS } from '../../config/constants.mjs';
import { buildCanonicalJobUrl, isValidJobId } from '../../shared/job-id.mjs';

const POST_URN = /^urn:li:(?:share|ugcPost):[1-9]\d{0,19}$/u;
const POST_URL = /^https:\/\/(?:www\.)?linkedin\.com\/feed\/update\/(urn:li:(?:share|ugcPost):[1-9]\d{0,19})\/?$/u;

function linkedInUrn(receipt) {
  if (!isValidJobId(receipt?.jobId) || typeof receipt.id !== 'string'
    || (receipt.status !== undefined && !['published', 'reconciled'].includes(receipt.status))) return null;
  const fromUrl = typeof receipt.url === 'string' && POST_URL.exec(receipt.url)?.[1];
  if (POST_URN.test(receipt.id)) {
    if (receipt.provider && receipt.provider !== 'direct') return null;
    return receipt.url == null || receipt.id === fromUrl ? receipt.id : null;
  }
  // Buffer IDs refer to scheduling records. Only the native permalink identifies the live post.
  if ((receipt.provider && receipt.provider !== 'buffer')
    || (receipt.acceptedProvider && receipt.acceptedProvider !== 'buffer')) return null;
  if (!/^[a-f0-9]{24}$/iu.test(receipt.id)
    || (receipt.acceptedProviderId != null && receipt.acceptedProviderId !== receipt.id)) return null;
  return fromUrl;
}

function linksToJob(post, jobId) {
  const url = buildCanonicalJobUrl(jobId);
  const source = post.content?.article?.source;
  if (source != null) return source === url;
  return typeof post.commentary === 'string' && post.commentary.split(/\s+/u).includes(url);
}

function failure(status) {
  if (status === 404) return 'absent';
  if ([408, 409, 425, 429].includes(status) || status >= 500) return 'retry';
  return 'blocked';
}

export async function withdrawBuffer(channel, receipt, { env = process.env, fetchImpl = fetch } = {}) {
  // Buffer cannot retract sent posts. X has no native user credentials in this publisher.
  if (channel !== 'linkedin') return 'unsupported';
  const urn = linkedInUrn(receipt);
  const { LINKEDIN_ACCESS_TOKEN: token, LINKEDIN_ORGANIZATION_ID: org, LINKEDIN_API_VERSION: version } = env;
  const origin = env.LINKEDIN_API_ORIGIN || LINKEDIN_API_ORIGIN;
  if (!token) return 'unsupported';
  if (!urn || ![LINKEDIN_API_ORIGIN, `${LINKEDIN_API_ORIGIN}/`].includes(origin)
    || typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/u.test(token)
    || typeof org !== 'string' || !/^[1-9]\d{0,19}$/u.test(org)
    || typeof version !== 'string' || !/^20\d\d(?:0[1-9]|1[0-2])$/u.test(version)) return 'blocked';

  const endpoint = `${LINKEDIN_API_ORIGIN}/rest/posts/${encodeURIComponent(urn)}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Linkedin-Version': version,
    'X-Restli-Protocol-Version': '2.0.0',
  };
  try {
    const lookup = await fetchImpl(`${endpoint}?viewContext=AUTHOR`, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (lookup.redirected) return 'blocked';
    if (lookup.status !== 200) return failure(lookup.status);
    const post = await lookup.json();
    if (post?.id !== urn || post.author !== `urn:li:organization:${org}`
      || post.lifecycleState !== 'PUBLISHED' || !linksToJob(post, receipt.jobId)) return 'blocked';
    const response = await fetchImpl(endpoint, {
      method: 'DELETE', headers: { ...headers, 'X-RestLi-Method': 'DELETE' },
      redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.redirected) return 'blocked';
    return response.status === 204 ? 'deleted' : failure(response.status);
  } catch {
    return 'retry';
  }
}
