import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { requestIncrementalBridgeDeployment } from '../deploy/web-deploy-client.mjs';
import { createBridgeHtml } from '../render/html-page.mjs';
import { createInstagramCardSvg, renderInstagramCardJpeg, renderSocialCardPng } from '../render/social-card.mjs';
import { INSTAGRAM_CARD_VERSION, SOCIAL_VIDEO_VERSION } from '../../config/constants.mjs';
import { sha256 } from '../../shared/hash.mjs';
import { defaultArtworkDirection } from '../render/job-poster-model.mjs';
import { prepareSocialPublication, submitSocialPublication } from './platform-publisher.mjs';

export async function renderBridgeArtifacts(job, {
  wordmarkSvg,
  outputRoot,
  origin,
  direction = defaultArtworkDirection(job.id),
}) {
  const directory = resolve(outputRoot, 'jobs', job.id);
  const htmlPath = resolve(directory, 'index.html');
  const imagePath = resolve(directory, 'opengraph-image.png');
  const instagramSvgPath = resolve(directory, 'instagram-image.svg');
  const instagramJpegPath = resolve(directory, 'instagram-image.jpg');
  const [png, instagramSvgSource, instagramJpeg] = await Promise.all([
    renderSocialCardPng(job, { wordmarkSvg, direction }),
    Promise.resolve(createInstagramCardSvg(job, { wordmarkSvg, direction })),
    renderInstagramCardJpeg(job, { wordmarkSvg, direction }),
  ]);
  const pngHash = sha256(png);
  const htmlSource = createBridgeHtml(job, { origin, imageHash: pngHash });
  const html = Buffer.from(htmlSource, 'utf8');
  const instagramSvg = Buffer.from(instagramSvgSource, 'utf8');
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(htmlPath, html),
    writeFile(imagePath, png),
    writeFile(instagramSvgPath, instagramSvg),
    writeFile(instagramJpegPath, instagramJpeg),
  ]);
  return Object.freeze({
    htmlPath,
    imagePath,
    instagramSvgPath,
    instagramJpegPath,
    html,
    png,
    instagramSvg,
    instagramJpeg,
    pngHash,
    instagramSvgHash: sha256(instagramSvg),
    instagramJpegHash: sha256(instagramJpeg),
  });
}

export async function loadCanonicalWordmark(path) {
  return readFile(path, 'utf8');
}

export function createBridgePublisher({
  config,
  wordmarkSvg,
  outputRoot,
  instagramFeedMediaKind = 'image',
  fetchImpl = globalThis.fetch,
  requestDeployment = requestIncrementalBridgeDeployment,
}) {
  if (!config?.webDeploy) {
    throw new Error('Web deploy configuration is required for bridge publication');
  }
  if (instagramFeedMediaKind !== 'image' && instagramFeedMediaKind !== 'reel') {
    throw new Error('Instagram feed media kind is invalid');
  }
  return async function publishBridge({ job, reason, direction = defaultArtworkDirection(job.id) }) {
    if (job.factualVersion === 1) {
      throw new Error('Factual jobs need verified R2 media. Legacy deployment is disabled for those jobs.');
    }
    const artifacts = await renderBridgeArtifacts(job, {
      wordmarkSvg,
      outputRoot,
      origin: config.publicSiteOrigin,
      direction,
    });
    if (config.platformShadow) {
      const prepared = await prepareSocialPublication({
        job, mediaPath: artifacts.imagePath, outboxDirectory: resolve(outputRoot, '.publishing/outbox'),
      });
      const result = await submitSocialPublication({ path: prepared.path, transport: {
        ...config.platformShadow,
        fetch: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) }),
      } });
      if (result.outcome === 'retry-later') throw new Error('Platform shadow capacity deferred; retained handoff');
    }
    const deployment = await requestDeployment({
      jobId: job.id,
      contentHash: job.contentHash,
      expectedPngHash: artifacts.pngHash,
      expectedInstagramSvgHash: artifacts.instagramSvgHash,
      ...(instagramFeedMediaKind === 'image' ? {
        expectedInstagramJpegHash: artifacts.instagramJpegHash,
        instagramJpeg: artifacts.instagramJpeg,
      } : {
        expectedSocialVideoVersion: SOCIAL_VIDEO_VERSION,
      }),
      instagramFeedMediaKind,
      expectedInstagramCardVersion: INSTAGRAM_CARD_VERSION,
      forceDeployment: instagramFeedMediaKind === 'reel' && reason === 'instagram_card_upgrade',
      html: artifacts.html,
      image: artifacts.png,
      instagramSvg: artifacts.instagramSvg,
      repository: config.webDeploy.repository,
      token: config.webDeploy.token,
      origin: config.publicSiteOrigin,
      fetchImpl,
    });
    return Object.freeze({
      status: deployment.status,
      canonicalUrl: deployment.verification.canonicalUrl,
      imageUrl: deployment.verification.imageUrl,
      instagramImageUrl: deployment.verification.instagramImageUrl,
      pngHash: artifacts.pngHash,
      instagramSvgHash: artifacts.instagramSvgHash,
      instagramCardVersion: INSTAGRAM_CARD_VERSION,
      visualDirection: direction,
      ...(instagramFeedMediaKind === 'image' ? {
        ...(deployment.verification.instagramFeedMediaKind === 'image'
          ? { instagramFeedMediaKind: deployment.verification.instagramFeedMediaKind }
          : {}),
        ...(typeof deployment.verification.instagramJpegHash === 'string'
          ? { instagramJpegHash: deployment.verification.instagramJpegHash }
          : {}),
      } : {
        socialVideoUrl: deployment.verification.socialVideoUrl,
        socialVideoCoverUrl: deployment.verification.socialVideoCoverUrl,
        socialVideoVersion: SOCIAL_VIDEO_VERSION,
      }),
    });
  };
}
