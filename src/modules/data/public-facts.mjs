import { sha256 } from '../../shared/hash.mjs';

// The publisher receives historical snapshots too. Never pass issue prose or contact data
// to renderers, shadow handoffs or provider clients, even during recovery.
const RESTRICTED = /[\p{Sc}@]|\b(?:usd|brl|eur|gbp|inr|cad|jpy|mxn)(?=\d)|\b(?:brl|usd|eur|gbp|jpy|cad|aud|mxn|inr|rub|cny|chf|salary|sal[aá]rio|remunera[cç][aã]o|compensation|whats(?:app)?|telegram|mailto|tel|cpf|cnpj)\b|(?:https?:\/\/|www\.|\b[\w.-]+\.(?:com|br|io|dev|org|me|ly|gg)\b)|\d[.,\d]*\s*(?:k|mil|reais|d[oó]lares|euros)\b|(?:\d[\s().,+/-]*){4,}/iu;
export function publicField(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '').trim();
  return normalized && !RESTRICTED.test(normalized) ? value.trim() : null;
}

export function publicJob(job) {
  const title = publicField(job.title);
  if (!title) {
    const error = new Error('Social title requires review');
    error.code = 'social_title_review_required';
    throw error;
  }
  const companyName = publicField(job.companyName);
  // On factual records country/region belong to the source community. Only
  // jobLocation describes the opening. Keep this projection safe to repeat.
  const indexed = job.factualVersion === 1;
  const country = publicField(indexed ? job.jobLocation?.country : job.country);
  const region = publicField(indexed ? job.jobLocation?.city : job.region);
  const workModel = ['remote', 'hybrid', 'on-site'].includes(job.jobLocation?.workModel)
    ? job.jobLocation.workModel : null;
  const tags = (Array.isArray(job.tags) ? job.tags : []).map(publicField).filter(Boolean);
  if (indexed && workModel && !tags.includes(workModel)) tags.push(workModel);
  const community = publicField(job.community?.name);
  const description = [title, companyName, country, region].filter(Boolean).join(' · ');
  const socialTitle = publicField(job.socialTitle);
  const { id, sourceId, sourceType, createdAt, updatedAt, issueState, repository, contentHash, factualVersion } = job;
  return Object.freeze({
    id, sourceId, sourceType, createdAt, updatedAt, issueState, repository, contentHash, factualVersion,
    title, ...(socialTitle ? { socialTitle } : {}),
    companyName, country, region, community: community ? { name: community } : null,
    description, excerpt: description,
    ...(indexed ? { jobLocation: { country, city: region, workModel } } : {}),
    tags,
  });
}

// Keep this projection aligned with the web entity sent by data-pipeline.
// Aging alone must not invalidate media or trigger another upload.
export function factualDigest(job) {
  return sha256(JSON.stringify({ ...job, freshness: undefined }));
}
