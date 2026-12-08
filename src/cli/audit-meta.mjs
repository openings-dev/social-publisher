import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INSTAGRAM_API_ORIGIN, THREADS_API_URL } from '../config/constants.mjs';

const integer = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export async function auditMeta({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const checks = [];
  const providers = [
    { provider: 'instagram', enabled: env.INSTAGRAM_AUTO_PUBLISH === 'true' || env.INSTAGRAM_STORY_AUTO_PUBLISH === 'true' || env.INSTAGRAM_EDITORIAL_AUTO_PUBLISH === 'true',
      token: env.INSTAGRAM_ACCESS_TOKEN, base: `${env.INSTAGRAM_API_ORIGIN || INSTAGRAM_API_ORIGIN}/${env.META_GRAPH_VERSION}`,
      account: env.INSTAGRAM_USER_ID, origin: INSTAGRAM_API_ORIGIN,
      valid: /^v\d+\.\d+$/u.test(env.META_GRAPH_VERSION ?? '') && /^\d+$/u.test(env.INSTAGRAM_USER_ID ?? ''), edge: 'media', fields: 'id,caption,permalink,timestamp' },
    { provider: 'threads', enabled: env.THREADS_AUTO_PUBLISH === 'true', token: env.THREADS_ACCESS_TOKEN,
      base: env.THREADS_API_URL || THREADS_API_URL, account: 'me', origin: new URL(THREADS_API_URL).origin,
      valid: true, edge: 'threads', fields: 'id,text,permalink,timestamp' },
  ];
  for (const provider of providers) {
    if (!provider.enabled) { checks.push({ provider: provider.provider, outcome: 'disabled' }); continue; }
    let base;
    try { base = new URL(provider.base); } catch { /* reported below */ }
    if (!provider.valid || !provider.token?.trim() || !base || base.origin !== provider.origin || base.username || base.password || base.search || base.hash) {
      checks.push({ provider: provider.provider, outcome: 'configuration' }); continue;
    }
    for (const [operation, suffix, fields] of [
      ['identity', provider.account, 'id,username'],
      ['history', `${provider.account}/${provider.edge}`, provider.fields],
    ]) {
      const url = new URL(`${provider.base.replace(/\/$/u, '')}/${suffix}`);
      url.searchParams.set('fields', fields);
      if (operation === 'history') url.searchParams.set('limit', '50');
      try {
        const response = await fetchImpl(url, { method: 'GET', redirect: 'error',
          headers: { Authorization: `Bearer ${provider.token}` }, signal: AbortSignal.timeout(15_000) });
        const payload = await response.json();
        const code = integer(payload?.error?.code);
        const subcode = integer(payload?.error?.error_subcode);
        const ok = response.ok && (operation === 'identity' ? typeof payload?.id === 'string' : Array.isArray(payload?.data));
        checks.push({ provider: provider.provider, operation, outcome: ok ? 'healthy'
          : code === 190 || code === 102 || response.status === 401 ? 'authentication'
            : code === 10 || code === 200 || response.status === 403 ? 'permission' : 'provider_error',
          httpStatus: integer(response.status), providerCode: code, providerSubcode: subcode,
          ...(ok && operation === 'history' ? { returned: payload.data.length, hasNext: Boolean(payload.paging?.next) } : {}) });
      } catch { checks.push({ provider: provider.provider, operation, outcome: 'unavailable' }); }
    }
  }
  return { outcome: checks.every(check => ['healthy', 'disabled'].includes(check.outcome)) ? 'healthy' : 'blocked', checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await auditMeta();
  console.log(JSON.stringify(result));
  if (result.outcome !== 'healthy') process.exitCode = 1;
}
