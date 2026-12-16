import { sha256 } from '../../shared/hash.mjs';
import { isValidJobId } from '../../shared/job-id.mjs';
import { validateOpeningsR2Manifest } from '../publishing/openings-r2-manifest.mjs';
import { factualDigest, publicField } from './public-facts.mjs';

const ISSUE = /^([A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*)#([1-9]\d*)$/u;
const HASH = /^[a-f0-9]{64}$/u;
const MAX_SOURCES = 5;

export function canPublish(job) {
  return job?.factualVersion === 1 && job.publicationHold !== true
    && job.issueState === 'open' && job.sourceType === 'github-issue'
    && isValidJobId(job.id) && HASH.test(job.contentHash)
    && ISSUE.test(job.sourceId) && !!publicField(job.title);
}

export function currentMedia(item, current) {
  const result = item.bridge?.result;
  if (result?.status !== 'hosted' || result.factualDigest !== factualDigest(current)) return false;
  try {
    const manifest = validateOpeningsR2Manifest(item.r2Media, item);
    const roles = {
      opengraph: ['imageUrl', 'pngHash'],
      'instagram-feed': ['instagramImageUrl', 'instagramJpegHash'],
      'social-video': ['socialVideoUrl'],
    };
    return Object.entries(roles).every(([role, [urlKey, hashKey]]) => {
      const file = manifest.files.find(entry => entry.role === role);
      if (!file) return result[urlKey] === undefined;
      return file.uploadState === 'verified' && file.url === result[urlKey]
        && (!hashKey || file.sha256 === result[hashKey]);
    });
  } catch {
    return false;
  }
}

// Compare against main, even when processing an older dispatch or retry. Network failures
// must stop publication but are never evidence of a withdrawal. No raw GitHub content is saved.
export async function verifySource(item, { job, token, fetchImpl = fetch } = {}) {
  if (item.indexPolicyVersion !== 1 || !isValidJobId(item.jobId)
    || !HASH.test(item.contentHash) || (job && !canPublish(job))) return 'held';
  const read = async (path, raw = false) => {
    const response = await fetchImpl(`https://api.github.com/repos/${path}`, {
      headers: {
        accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404 || response.status === 410) return null;
    if (!response.ok) throw new Error('Source unavailable');
    return response.json();
  };
  try {
    const bucket = item.jobId.slice(3, 5);
    const latest = await read(`openings-dev/data-pipeline/contents/snapshots/opportunities/api/jobs/${bucket}.json?ref=main`, true);
    const current = latest?.items?.[item.jobId];
    if (!canPublish(current) || current.id !== item.jobId || current.sourceId !== item.sourceId
      || current.contentHash !== item.contentHash) return 'held';
    if (job && factualDigest(job) !== factualDigest(current)) return 'held';
    if (item.bridge?.status === 'published' && !currentMedia(item, current)) return 'held';
    const sources = current.sources ?? [current];
    if (!Array.isArray(sources) || sources.length > MAX_SOURCES
      || !sources.some(source => source.sourceId === current.sourceId && source.contentHash === current.contentHash)) return 'held';
    for (const source of sources) {
      const match = ISSUE.exec(source.sourceId);
      if (!match || source.publicationHold === true || !HASH.test(source.contentHash)) return 'held';
      const [, repository, number] = match;
      const issue = await read(`${repository}/issues/${number}`);
      if (issue?.state !== 'open' || issue.pull_request || String(issue.number) !== number
        || issue.html_url?.toLowerCase() !== `https://github.com/${repository.toLowerCase()}/issues/${number}`
        || !issue.body?.trim() || !issue.title?.trim()
        || sha256(JSON.stringify({ title: issue.title, body: issue.body })) !== source.contentHash) return 'held';
    }
    return 'active';
  } catch {
    return 'unavailable';
  }
}

export function sourceVerifier(token, fetchImpl = fetch) {
  let budget = 48;
  return (item, job) => verifySource(item, {
    job, token,
    fetchImpl: async (...args) => {
      if (budget <= 0) throw new Error('Source check budget reached');
      budget -= 1;
      const response = await fetchImpl(...args);
      const remaining = response.headers?.get('x-ratelimit-remaining');
      if (remaining != null && Number(remaining) <= 10) budget = 0;
      return response;
    },
  });
}
