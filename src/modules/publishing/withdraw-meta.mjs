import { INSTAGRAM_API_ORIGIN, REQUEST_TIMEOUT_MS, THREADS_API_URL } from '../../config/constants.mjs';
import { buildCanonicalJobUrl, isValidJobId } from '../../shared/job-id.mjs';

const validId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);
const validToken = value => typeof value === 'string' && /^[!-~]{1,4096}$/u.test(value);
const account = 'openingshq';

function postKey(channel, url) {
  if (typeof url !== 'string') return null;
  if (channel === 'threads') {
    return /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@openingshq\/post\/([\w-]{1,128})\/?$/u.exec(url)?.[1] ?? null;
  }
  if (channel === 'instagramStory') {
    return /^https:\/\/(?:www\.)?instagram\.com\/stories\/openingshq\/([1-9]\d{0,19})\/?$/u.exec(url)?.[1] ?? null;
  }
  return /^https:\/\/(?:www\.)?instagram\.com\/(?:openingshq\/)?(?:p|reels?)\/([\w-]{1,128})\/?$/u.exec(url)?.[1] ?? null;
}

function configuration(channel, env) {
  if (channel === 'threads') {
    // https://developers.facebook.com/documentation/threads/posts/delete-posts
    if (!env.THREADS_ACCESS_TOKEN) return 'unsupported';
    const base = env.THREADS_API_URL || THREADS_API_URL;
    if (![THREADS_API_URL, 'https://graph.threads.com/v1.0'].includes(base)
      || !validToken(env.THREADS_ACCESS_TOKEN)) return 'blocked';
    return { base, token: env.THREADS_ACCESS_TOKEN, profile: 'me' };
  }
  if (channel !== 'instagram' && channel !== 'instagramStory') return 'unsupported';

  // Media deletion requires Facebook Login for Business, never an Instagram Login token.
  // https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media#delete
  const token = env.INSTAGRAM_FACEBOOK_USER_ACCESS_TOKEN;
  if (!token) return 'unsupported';
  const profile = env.INSTAGRAM_FACEBOOK_USER_ID || env.INSTAGRAM_USER_ID;
  const version = env.META_GRAPH_VERSION;
  if (!validId(profile) || !validToken(token) || typeof version !== 'string' || !/^v[1-9]\d?\.\d+$/u.test(version)
    || (env.INSTAGRAM_API_ORIGIN && ![INSTAGRAM_API_ORIGIN, 'https://graph.facebook.com'].includes(env.INSTAGRAM_API_ORIGIN))) {
    return 'blocked';
  }
  return { base: 'https://graph.facebook.com/' + version, token, profile };
}

export async function withdrawMeta(channel, receipt, { env = process.env, fetchImpl = fetch, onBlock } = {}) {
  function block(reason) {
    onBlock?.(reason);
    return 'blocked';
  }
  const config = configuration(channel, env);
  if (typeof config === 'string') return config;
  const id = receipt?.id;
  const key = postKey(channel, receipt?.url);
  if (!validId(id) || !key || !isValidJobId(receipt.jobId)
    || (receipt.status !== undefined && !['published', 'reconciled'].includes(receipt.status))) return 'blocked';
  const canonical = buildCanonicalJobUrl(receipt.jobId);
  if (receipt.canonicalUrl != null && receipt.canonicalUrl !== canonical) return 'blocked';

  async function request(target, fields) {
    const url = new URL(config.base + '/' + target);
    if (fields) url.searchParams.set('fields', fields);
    let response;
    try {
      response = await fetchImpl(url, {
        method: fields ? 'GET' : 'DELETE',
        headers: { Authorization: 'Bearer ' + config.token },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return 'retry';
    }
    if (response.redirected) return 'blocked';
    let body;
    try { body = await response.json(); } catch { /* A 404 may have an empty body. */ }
    const error = body?.error;
    // Never expose account data, post identifiers or raw provider messages in checks.
    const step = !fields ? 'delete' : target === config.profile ? 'profile' : 'media';
    const failure = () => block([step, response.status, error?.code, error?.error_subcode]
      .filter(v => v === step || (Number.isInteger(v) && v >= 0 && v < 1e8)).join('_'));
    if ([401, 403].includes(response.status) || [10, 102, 190, 200].includes(error?.code)) return failure();
    if (response.status === 429 || response.status === 408 || response.status >= 500
      || error?.is_transient || [4, 17, 32, 613].includes(error?.code)) return 'retry';
    if (channel !== 'threads' && error?.error_subcode === 2207073) return 'unsupported';
    // Graph 100/33 can also mean insufficient permissions. Never count it as removal.
    if (response.status === 404 && target === id && target !== config.profile && !error) return 'absent';
    if (!response.ok || error || !body || typeof body !== 'object') return failure();
    return body;
  }

  const identity = await request(config.profile, 'id,username');
  if (typeof identity === 'string') return identity;
  if (!validId(identity.id) || identity.username !== account || identity.id === id
    || (channel !== 'threads' && identity.id !== config.profile)) return block('profile_identity');

  const fields = 'id,owner,username,permalink' + (channel === 'threads'
    ? ',text,link_attachment_url' : ',media_product_type,caption');
  const media = await request(id, fields);
  if (typeof media === 'string') return media;
  if (media.id !== id || media.owner?.id !== identity.id || media.username !== account
    || postKey(channel, media.permalink) !== key) return block('media_identity');
  if (channel !== 'threads') {
    if (media.media_product_type === 'AD') return 'unsupported';
    const allowed = channel === 'instagramStory' ? ['STORY'] : ['FEED', 'REELS'];
    if (!allowed.includes(media.media_product_type)) return 'blocked';
  }
  // Stories have no job link in the caption. Their provider ID, story URL, owner and type must all match.
  if (channel === 'threads' && media.link_attachment_url != null) {
    if (media.link_attachment_url !== canonical) return block('attachment_link');
  } else if (channel !== 'instagramStory') {
    const text = channel === 'threads' ? media.text : media.caption;
    if (typeof text !== 'string' || !text.split(/\s+/u).includes(canonical)) return block('job_link');
  }

  const result = await request(id);
  if (typeof result === 'string') return result;
  return result.success === true && result.deleted_id === id ? 'deleted' : block('delete_unconfirmed');
}
