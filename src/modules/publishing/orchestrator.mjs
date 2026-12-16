import { factualDigest, publicJob } from '../data/public-facts.mjs';
import { collectBridgeJobs, collectDelta } from '../intake/collect-delta.mjs';
import {
  DEFAULT_SOCIAL_CHANNELS,
  SOCIAL_CHANNELS,
  TWITTER_POST_MAX_GRAPHEMES,
} from '../../config/constants.mjs';
import { isEligibleNewJob } from '../intake/eligibility.mjs';
import { formatSocialPost } from '../render/format-job.mjs';
import {
  enqueueBridgeWork,
  enqueueJob,
  retireQueueChannels,
  queuedArtworkDirection,
  reservePublicationArtwork,
  markJobClosed,
  markMissingJobsClosed,
  interruptedPublicationReview,
  isCompletedPublicationQueueItem,
  isInterruptedInstagramImage,
  isReadyQueueItem,
  missingCompletedPublicationJobIds,
  selectNextQueueItem,
  transitionPendingBridgeStage,
  transitionQueueStage,
} from '../state/queue-operations.mjs';
import {
  validateIntakeState,
  validatePublicationsState,
  validateQueueState,
  validateSnapshotReference,
} from '../state/state-model.mjs';
import { hasInstagramFeedImage, pendingBridgeMediaResult, retainedStoryMedia } from './instagram-media-provenance.mjs';
import { updateOpeningsR2Consumer } from './openings-r2-manifest.mjs';

const READY_STATUSES = new Set(['pending', 'retryable']);

function snapshotReference(snapshot) {
  return validateSnapshotReference({
    commit: snapshot.commit,
    generatedAt: snapshot.generatedAt,
    dataHash: snapshot.dataHash,
  });
}

function assertSnapshot(snapshot, label) {
  if (!snapshot || !(snapshot.jobsById instanceof Map)) {
    throw new Error(`${label} must be a loaded snapshot`);
  }
  snapshotReference(snapshot);
  return snapshot;
}

function assertNow(now) {
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
    throw new Error('now must be an ISO date');
  }
  return now;
}

function sameSnapshot(left, right) {
  return left.commit === right.commit
    && left.generatedAt === right.generatedAt
    && left.dataHash === right.dataHash;
}

function safeErrorCode(error, stage) {
  const text = error instanceof Error ? `${error.name} ${error.message}`.toLowerCase() : '';
  if ((stage === 'linkedin' || stage === 'twitter')
    && typeof error?.code === 'string'
    && /^buffer_(?:authentication|configuration|graphql|reconciliation|media|publication|processing|rate_limit|response)$/u
      .test(error.code)) {
    return error.code;
  }
  if (typeof error?.code === 'string'
    && new RegExp(`^${stage}_[a-z0-9_]{1,48}$`, 'u').test(error.code)) {
    return error.code;
  }
  if (/rate.?limit|too many requests|\b429\b/.test(text)) {
    return 'rate_limit';
  }
  if (/auth|credential|unauthorized|forbidden|\b401\b|\b403\b/.test(text)) {
    return 'authentication';
  }
  if (/validation|invalid|schema/.test(text)) {
    return 'validation';
  }
  if (stage === 'bridge' || /ftp|deploy|verification/.test(text)) {
    return 'deployment';
  }
  return 'provider';
}

function removePendingBridges(intakeState, jobIds) {
  const removed = new Set(jobIds);
  return validateIntakeState({
    ...intakeState,
    pendingBridges: intakeState.pendingBridges.filter((bridge) => !removed.has(bridge.jobId)),
  });
}

function assertMaxBridgeAttempts(value) {
  if (value !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(value) || value < 1)) {
    throw new Error('maxBridgeAttempts must be a positive integer');
  }
  return value;
}

export function validateIntakeStrategy(value) {
  if (value !== 'legacy' && value !== 'selected-media-owner') {
    throw new Error('Intake strategy is invalid');
  }
  return value;
}

export function validateMaxQueueAdditions(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('maxQueueAdditions must be a positive integer');
  }
  return value;
}

function intakeSummary({ baseline = false, bridges = 0, queued = 0, removed = 0, complete, error = null }) {
  return Object.freeze({ baseline, bridges, queued, removed, complete, error });
}

function recordRemovedJobs(intakeState, removedJobs) {
  const removed = new Set(intakeState.removedJobs);
  for (const job of removedJobs) {
    removed.add(job.id);
  }
  return validateIntakeState({ ...intakeState, removedJobs: [...removed] });
}

function queueBridgePublished(queueState, jobId, result, at) {
  if (findQueueItem(queueState, jobId)?.bridge.status === 'published') {
    return queueState;
  }
  let next = transitionQueueStage(queueState, jobId, 'bridge', 'publishing', { at });
  next = transitionQueueStage(next, jobId, 'bridge', 'published', { at, result });
  return next;
}

function updateQueuedRevision(queueState, job, snapshot) {
  const index = queueState.items.findIndex((item) => item.jobId === job.id);
  if (index < 0) {
    throw new Error(`Queue item not found: ${job.id}`);
  }
  const current = queueState.items[index];
  if (current.contentHash === job.contentHash) {
    return queueState;
  }
  const history = [
    ...(current.r2MediaHistory ?? []),
    ...(current.r2Media ? [current.r2Media] : []),
  ];
  if (history.length > 16) {
    throw new Error('R2 media history requires cleanup before another content revision');
  }
  const { r2Media: _r2Media, mediaOwner: _mediaOwner, ...revisionBase } = current;
  const items = queueState.items.slice();
  items[index] = {
    ...revisionBase,
    ...(history.length > 0 ? { r2MediaHistory: history } : {}),
    sourceId: job.sourceId,
    contentHash: job.contentHash,
    dataCommit: snapshot.commit,
    dataHash: snapshot.dataHash,
    bridge: {
      status: 'pending',
      attempts: 0,
      updatedAt: null,
      lastError: null,
      lastReset: null,
      result: pendingBridgeMediaResult(current),
    },
  };
  return validateQueueState({ ...queueState, items });
}

function needsInstagramBridgeUpgrade(item) {
  if (item.bridge.status !== 'published') return false;
  const artworkChanged = item.visualDirection !== undefined
    && item.bridge.result?.visualDirection !== item.visualDirection;
  return artworkChanged || (READY_STATUSES.has(item.instagram.status)
    && !hasInstagramFeedImage(item.bridge.result));
}

function invalidateStaleInstagramBridge(queueState, jobId, at) {
  const index = queueState.items.findIndex((item) => item.jobId === jobId);
  if (index < 0) {
    throw new Error(`Queue item not found: ${jobId}`);
  }
  const current = queueState.items[index];
  if (!needsInstagramBridgeUpgrade(current)) {
    return queueState;
  }
  const items = queueState.items.slice();
  items[index] = {
    ...current,
    bridge: {
      status: 'pending',
      attempts: 0,
      updatedAt: at,
      lastError: null,
      lastReset: { at, reason: 'instagram_card_upgrade' },
      result: pendingBridgeMediaResult(current),
    },
  };
  return validateQueueState({ ...queueState, items });
}

function completePublication(publicationsState, item, at) {
  const publication = {
    status: 'completed',
    contentHash: item.contentHash,
    dataCommit: item.dataCommit,
    dataHash: item.dataHash,
    completedAt: at,
    bluesky: item.bluesky.result,
    mastodon: item.mastodon.result,
    threads: item.threads.result,
    instagram: item.instagram.result,
    linkedin: item.linkedin.result,
    twitter: item.twitter.result,
    instagramStory: item.instagramStory.result,
  };
  return validatePublicationsState({
    ...publicationsState,
    jobs: { ...publicationsState.jobs, [item.jobId]: publication },
  });
}

function repairCompletedPublications(publicationsState, queueState) {
  let next = publicationsState;
  for (const item of queueState.items) {
    if (next.jobs[item.jobId] !== undefined) continue;
    if (!isCompletedPublicationQueueItem(item)) continue;
    const completedAt = SOCIAL_CHANNELS
      .map((channel) => item[channel].updatedAt)
      .filter((value) => typeof value === 'string' && Number.isFinite(Date.parse(value)))
      .sort((left, right) => Date.parse(right) - Date.parse(left))[0]
      ?? item.publicationCreatedAt;
    next = completePublication(next, item, completedAt);
  }
  return next;
}

function findQueueItem(queueState, jobId) {
  return queueState.items.find((item) => item.jobId === jobId) ?? null;
}

function exactFailedBridgeCheckpoint(intakeState, job, snapshot) {
  return intakeState.pendingBridges.find((bridge) => bridge.jobId === job.id
    && bridge.contentHash === job.contentHash
    && bridge.dataCommit === snapshot.commit
    && bridge.dataHash === snapshot.dataHash
    && bridge.reason === 'new'
    && bridge.stage.status === 'failed') ?? null;
}

function transferFailedBridgeCheckpoint(queueState, intakeState, job, snapshot, checkpoint) {
  const itemIndex = queueState.items.findIndex((item) => item.jobId === job.id);
  if (itemIndex < 0) throw new Error('Transferred bridge queue item is missing');
  const items = queueState.items.slice();
  items[itemIndex] = {
    ...items[itemIndex],
    bridge: checkpoint.stage,
    legacyBridgeProvenance: {
      jobId: job.id,
      contentHash: job.contentHash,
      dataCommit: snapshot.commit,
      dataHash: snapshot.dataHash,
      reason: 'new',
    },
  };
  return {
    queueState: validateQueueState({ ...queueState, items }),
    intakeState: validateIntakeState({
      ...intakeState,
      pendingBridges: intakeState.pendingBridges.filter((bridge) => bridge !== checkpoint),
    }),
  };
}

function processSelectedMediaOwnerSnapshots({
  intakeState,
  queueState,
  publicationsState,
  snapshots,
  startIndex,
  enabledChannels,
  instagramStoryEnabled,
  maxQueueAdditions,
  now,
}) {
  let nextIntake = intakeState;
  let nextQueue = queueState;
  let queuedCount = 0;
  let removedCount = 0;
  for (let index = startIndex + 1; index < snapshots.length; index += 1) {
    const previous = snapshots[index - 1];
    const current = snapshots[index];
    const delta = collectDelta(previous, current);
    for (const job of delta.new) {
      if (!isEligibleNewJob(job, previous.generatedAt, publicationsState) || findQueueItem(nextQueue, job.id)) continue;
      if (queuedCount >= maxQueueAdditions) {
        return {
          intakeState: nextIntake,
          queueState: nextQueue,
          summary: intakeSummary({ queued: queuedCount, removed: removedCount, complete: false }),
        };
      }
      const checkpoint = exactFailedBridgeCheckpoint(nextIntake, job, current);
      nextQueue = enqueueJob(nextQueue, {
        job,
        snapshot: current,
        discoveredAt: now,
        enabledChannels,
        instagramStoryEnabled,
      });
      if (checkpoint !== null) {
        const transferred = transferFailedBridgeCheckpoint(nextQueue, nextIntake, job, current, checkpoint);
        nextQueue = transferred.queueState;
        nextIntake = transferred.intakeState;
      }
      queuedCount += 1;
    }
    nextIntake = recordRemovedJobs(nextIntake, delta.removed);
    removedCount += delta.removed.length;
    nextIntake = validateIntakeState({
      ...nextIntake,
      processedSnapshot: snapshotReference(current),
    });
  }
  return {
    intakeState: nextIntake,
    queueState: nextQueue,
    summary: intakeSummary({ queued: queuedCount, removed: removedCount, complete: true }),
  };
}

export async function processIntakeSnapshots({
  intakeState,
  queueState,
  publicationsState,
  snapshots,
  publishBridge,
  enabledChannels = DEFAULT_SOCIAL_CHANNELS,
  instagramStoryEnabled = false,
  maxBridgeAttempts = Number.POSITIVE_INFINITY,
  maxQueueAdditions = 25,
  strategy = 'legacy',
  now = new Date().toISOString(),
}) {
  validateIntakeStrategy(strategy);
  if (strategy === 'selected-media-owner') validateMaxQueueAdditions(maxQueueAdditions);
  let nextIntake = validateIntakeState(intakeState);
  let nextQueue = validateQueueState(queueState);
  const publications = validatePublicationsState(publicationsState);
  assertNow(now);
  assertMaxBridgeAttempts(maxBridgeAttempts);
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new Error('At least one loaded snapshot is required');
  }
  snapshots.forEach((snapshot, index) => assertSnapshot(snapshot, `snapshots[${index}]`));
  if (strategy === 'legacy' && typeof publishBridge !== 'function') {
    throw new Error('publishBridge must be a function');
  }

  const newestSnapshot = snapshots.at(-1);
  if (nextIntake.processedSnapshot === null) {
    nextIntake = validateIntakeState({
      ...nextIntake,
      processedSnapshot: snapshotReference(newestSnapshot),
    });
    return {
      intakeState: nextIntake,
      queueState: nextQueue,
      summary: intakeSummary({ baseline: true, complete: true }),
    };
  }

  const startIndex = snapshots.findIndex((snapshot) => sameSnapshot(snapshot, nextIntake.processedSnapshot));
  if (startIndex < 0) {
    throw new Error('Snapshot sequence does not include the processed watermark');
  }

  if (strategy === 'selected-media-owner') {
    return processSelectedMediaOwnerSnapshots({
      intakeState: nextIntake,
      queueState: nextQueue,
      publicationsState: publications,
      snapshots,
      startIndex,
      enabledChannels,
      instagramStoryEnabled,
      maxQueueAdditions,
      now,
    });
  }

  let bridgeCount = 0;
  let queuedCount = 0;
  let removedCount = 0;
  for (let index = startIndex + 1; index < snapshots.length; index += 1) {
    const previous = snapshots[index - 1];
    const current = snapshots[index];
    const delta = collectDelta(previous, current);
    const newIds = new Set(delta.new.map((job) => job.id));

    const bridgeJobs = collectBridgeJobs(delta);
    for (const job of bridgeJobs) {
      const reason = newIds.has(job.id) ? 'new' : 'changed';
      const checkpoint = nextIntake.pendingBridges.find((bridge) => (
        bridge.jobId === job.id && bridge.contentHash === job.contentHash
      ));
      if (checkpoint?.stage.status !== 'published' && bridgeCount >= maxBridgeAttempts) {
        return {
          intakeState: nextIntake,
          queueState: nextQueue,
          summary: intakeSummary({
            bridges: bridgeCount,
            queued: queuedCount,
            removed: removedCount,
            complete: false,
          }),
        };
      }
      nextIntake = enqueueBridgeWork(nextIntake, { job, snapshot: current, reason });
      let pendingBridge = nextIntake.pendingBridges.find((bridge) => bridge.jobId === job.id);
      let bridgeResult = pendingBridge.stage.result;
      if (pendingBridge.stage.status !== 'published') {
        if (pendingBridge.stage.status === 'failed') {
          return {
            intakeState: nextIntake,
            queueState: nextQueue,
            summary: intakeSummary({
              bridges: bridgeCount,
              queued: queuedCount,
              removed: removedCount,
              complete: false,
              error: pendingBridge.stage.lastError?.code ?? 'deployment',
            }),
          };
        }
        if (pendingBridge.stage.status === 'publishing') {
          nextIntake = transitionPendingBridgeStage(nextIntake, job.id, 'retryable', {
            at: now,
            errorCode: 'interrupted',
          });
          pendingBridge = nextIntake.pendingBridges.find((bridge) => bridge.jobId === job.id);
          if (pendingBridge.stage.status === 'failed') {
            return {
              intakeState: nextIntake,
              queueState: nextQueue,
              summary: intakeSummary({
                bridges: bridgeCount,
                queued: queuedCount,
                removed: removedCount,
                complete: false,
                error: pendingBridge.stage.lastError.code,
              }),
            };
          }
        }
        nextIntake = transitionPendingBridgeStage(nextIntake, job.id, 'publishing', { at: now });
        bridgeCount += 1;
        try {
          const direction = queuedArtworkDirection(nextQueue, job.id);
          bridgeResult = { ...await publishBridge({ job, snapshot: current, reason, direction }), visualDirection: direction };
          nextIntake = transitionPendingBridgeStage(nextIntake, job.id, 'published', {
            at: now,
            result: bridgeResult,
          });
        } catch (error) {
          const errorCode = safeErrorCode(error, 'bridge');
          nextIntake = transitionPendingBridgeStage(nextIntake, job.id, 'retryable', {
            at: now,
            errorCode,
          });
          return {
            intakeState: nextIntake,
            queueState: nextQueue,
            summary: intakeSummary({
              bridges: bridgeCount,
              queued: queuedCount,
              removed: removedCount,
              complete: false,
              error: errorCode,
            }),
          };
        }
      }

      if (reason === 'new' && isEligibleNewJob(job, previous.generatedAt, publications)) {
        const beforeCount = nextQueue.items.length;
        nextQueue = enqueueJob(nextQueue, {
          job,
          snapshot: current,
          discoveredAt: now,
          enabledChannels,
          instagramStoryEnabled,
        });
        if (nextQueue.items.length > beforeCount) {
          queuedCount += 1;
        }
        nextQueue = queueBridgePublished(nextQueue, job.id, bridgeResult, now);
      }
    }

    nextIntake = removePendingBridges(nextIntake, bridgeJobs.map((job) => job.id));
    nextIntake = recordRemovedJobs(nextIntake, delta.removed);
    removedCount += delta.removed.length;
    nextIntake = validateIntakeState({
      ...nextIntake,
      processedSnapshot: snapshotReference(current),
    });
  }

  return {
    intakeState: nextIntake,
    queueState: nextQueue,
    summary: intakeSummary({
      bridges: bridgeCount,
      queued: queuedCount,
      removed: removedCount,
      complete: true,
    }),
  };
}

async function publishQueueStage({
  queueState,
  item,
  stage,
  publish,
  post,
  job,
  now,
  checkpoint,
  intent,
  reconcileOnly = false,
}) {
  const recoveringImage = stage === 'instagram' && isInterruptedInstagramImage(item);
  if (!READY_STATUSES.has(item[stage].status) && !recoveringImage) {
    return queueState;
  }
  let next = recoveringImage
    ? queueState
    : transitionQueueStage(queueState, item.jobId, stage, 'publishing', { at: now, intent });
  await checkpoint({ phase: 'intent', stage, jobId: item.jobId, queueState: next });
  let checkpointPhase = 'receipt';
  try {
    const result = await publish({
      job,
      post,
      queueItem: findQueueItem(next, item.jobId),
      reconcileOnly: reconcileOnly || recoveringImage,
      onAccepted: async (accepted) => {
        if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted)
          || typeof accepted.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(accepted.id)
          || typeof accepted.provider !== 'string' || !/^[a-z0-9_-]{1,64}$/u.test(accepted.provider)
          || typeof accepted.status !== 'string' || !/^[a-z_]{1,32}$/u.test(accepted.status)) {
          throw new Error('Provider acceptance receipt is invalid');
        }
        next = validateQueueState({ ...next, items: next.items.map((entry) => entry.jobId === item.jobId
          ? {
            ...entry,
            [stage]: { ...entry[stage], result: {
              ...(entry[stage].result ?? {}),
              acceptedProviderId: accepted.id,
              acceptedProvider: accepted.provider,
              acceptedStatus: accepted.status,
            } },
            ...(entry.r2Media ? { r2Media: updateOpeningsR2Consumer(entry.r2Media, stage, {
              state: 'accepted', remoteId: accepted.id, updatedAt: now,
            }) } : {}),
          }
          : entry) });
        await checkpoint({ phase: 'accepted', stage, jobId: item.jobId, queueState: next });
      },
    });
    next = validateQueueState({ ...next, items: next.items.map((entry) => entry.jobId === item.jobId && entry.r2Media
      && entry.r2Media.files.some((file) => file.consumers.some((consumer) => consumer.channel === stage))
      ? { ...entry, r2Media: updateOpeningsR2Consumer(entry.r2Media, stage, {
        state: 'completed', remoteId: result.id, updatedAt: now,
      }) }
      : entry) });
    next = transitionQueueStage(next, item.jobId, stage, 'published', { at: now, result });
  } catch (error) {
    if (stage === 'mastodon' && /^[a-zA-Z0-9-]{1,128}$/.test(error?.platformPublicationId ?? '')) {
      next = validateQueueState({ ...next, items: next.items.map(entry => entry.jobId === item.jobId
        ? { ...entry, mastodon: { ...entry.mastodon, result: {
          ...(entry.mastodon.result ?? {}),
          executionOwner: 'cloudflare',
          platformPublicationId: error.platformPublicationId,
        } } } : entry) });
    }
    const imageRecoveryHold = stage === 'instagram'
      && (recoveringImage || error?.code === 'instagram_image_ambiguous');
    const failureStatus = imageRecoveryHold
      ? 'failed'
      : 'retryable';
    next = transitionQueueStage(next, item.jobId, stage, failureStatus, {
      at: now,
      errorCode: imageRecoveryHold ? 'instagram_image_ambiguous' : safeErrorCode(error, stage),
    });
    next = validateQueueState({ ...next, items: next.items.map((entry) => {
      if (entry.jobId !== item.jobId || !entry.r2Media
        || entry.r2Media.files.every((file) => file.consumers.every((consumer) => consumer.channel !== stage))) return entry;
      const existing = entry.r2Media.files.flatMap((file) => file.consumers)
        .find((consumer) => consumer.channel === stage);
      if (existing?.state === 'accepted') return entry;
      return { ...entry, r2Media: updateOpeningsR2Consumer(entry.r2Media, stage, {
        state: 'ambiguous', updatedAt: now,
      }) };
    }) });
    checkpointPhase = 'failure';
  }
  await checkpoint({ phase: checkpointPhase, stage, jobId: item.jobId, queueState: next });
  return next;
}

export async function processOnePublication({
  queueState,
  publicationsState,
  currentSnapshot,
  publishBridge,
  publishBluesky,
  publishMastodon,
  publishTwitter,
  publishThreads,
  publishInstagram,
  publishLinkedIn,
  enabledChannels = DEFAULT_SOCIAL_CHANNELS,
  disabledChannels = [],
  instagramStoryEnabled = false,
  preparePublicationJob = (job) => job,
  checkSource,
  now = new Date().toISOString(),
  jobId,
  checkpoint = async () => {},
}) {
  let nextQueue = retireQueueChannels(validateQueueState(queueState), disabledChannels, now);
  const validatedPublications = validatePublicationsState(publicationsState);
  const repairJobIds = missingCompletedPublicationJobIds(nextQueue, validatedPublications);
  let nextPublications = repairCompletedPublications(validatedPublications, nextQueue);
  assertSnapshot(currentSnapshot, 'currentSnapshot');
  assertNow(now);
  for (const [label, callback] of Object.entries({ publishBridge, publishBluesky, publishMastodon })) {
    if (typeof callback !== 'function') {
      throw new Error(`${label} must be a function`);
    }
  }
  if (typeof checkpoint !== 'function') {
    throw new Error('checkpoint must be a function');
  }

  let automaticallyClosedJobId = null;
  if (!jobId) {
    const previouslySelected = selectNextQueueItem(nextQueue, now);
    nextQueue = markMissingJobsClosed(nextQueue, currentSnapshot.jobsById.keys(), now);
    if (previouslySelected && !currentSnapshot.jobsById.has(previouslySelected.jobId)) {
      automaticallyClosedJobId = previouslySelected.jobId;
    }
  }

  if (jobId && !findQueueItem(nextQueue, jobId)) {
    if (nextPublications.jobs[jobId]?.status === 'completed') {
      return {
        queueState: nextQueue,
        publicationsState: nextPublications,
        outcome: 'already_published',
        selectedJobId: jobId,
      };
    }
    const controlledJob = currentSnapshot.jobsById.get(jobId);
    if (!controlledJob) {
      throw new Error(`Controlled job is not open in the current snapshot: ${jobId}`);
    }
    nextQueue = enqueueJob(nextQueue, {
      job: controlledJob,
      snapshot: currentSnapshot,
      discoveredAt: now,
      enabledChannels,
      instagramStoryEnabled,
    });
  }

  let selected = jobId ? findQueueItem(nextQueue, jobId) : selectNextQueueItem(nextQueue, now);
  if (!selected) {
    if (repairJobIds.length > 0) {
      return {
        queueState: nextQueue,
        publicationsState: nextPublications,
        outcome: 'ledger_repaired',
        selectedJobId: null,
      };
    }
    const review = interruptedPublicationReview(nextQueue);
    if (review.reviewRequiredCount > 0) {
      return {
        queueState: nextQueue,
        publicationsState: nextPublications,
        outcome: 'review_required',
        selectedJobId: null,
        ...review,
      };
    }
    return {
      queueState: nextQueue,
      publicationsState: nextPublications,
      outcome: automaticallyClosedJobId ? 'skipped_closed' : 'idle',
      selectedJobId: automaticallyClosedJobId,
    };
  }
  if (!isReadyQueueItem(selected)) {
    const review = interruptedPublicationReview({ ...nextQueue, items: [selected] });
    if (review.reviewRequiredCount > 0) {
      return {
        queueState: nextQueue,
        publicationsState: nextPublications,
        outcome: 'review_required',
        selectedJobId: selected.jobId,
        ...review,
      };
    }
  }
  const selectedJobId = selected.jobId;
  let job = currentSnapshot.jobsById.get(selected.jobId);
  if (!job) {
    nextQueue = markJobClosed(nextQueue, selected.jobId, now);
    return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'skipped_closed', selectedJobId };
  }

  if (isInterruptedInstagramImage(selected)) {
    const storedCanonicalUrl = selected.instagram.result.canonicalUrl;
    const recoveryPost = { ...formatSocialPost(job), canonicalUrl: storedCanonicalUrl };
    nextQueue = await publishQueueStage({
      queueState: nextQueue,
      item: selected,
      stage: 'instagram',
      publish: publishInstagram ?? (async () => {
        throw new Error('instagram publisher is unavailable');
      }),
      post: recoveryPost,
      job,
      now,
      checkpoint,
      reconcileOnly: true,
    });
    selected = findQueueItem(nextQueue, selected.jobId);
    if (isCompletedPublicationQueueItem(selected)) {
      nextPublications = completePublication(nextPublications, selected, now);
      return {
        queueState: nextQueue,
        publicationsState: nextPublications,
        outcome: 'completed',
        selectedJobId,
      };
    }
    return {
      queueState: nextQueue,
      publicationsState: nextPublications,
      outcome: 'partial',
      selectedJobId,
    };
  }

  // Do not repurpose a receipt for a new revision or trust pre-policy media.
  // A transient failure defers this attempt without consuming provider retries.
  const stop = (reason) => {
    if (reason === 'unavailable') {
      return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'source_unavailable', selectedJobId };
    }
    for (const stage of ['bridge', ...SOCIAL_CHANNELS, 'instagramStory']) {
      if (READY_STATUSES.has(selected[stage].status)) {
        nextQueue = transitionQueueStage(nextQueue, selectedJobId, stage, 'failed', {
          at: now, errorCode: reason === 'title_review_required' ? 'social_title_review_required' : 'source_review_required',
        });
      }
    }
    return { queueState: nextQueue, publicationsState: nextPublications,
      outcome: reason === 'title_review_required' ? reason : 'source_review_required', selectedJobId };
  };
  const source = job;
  if (checkSource) {
    const status = await checkSource(selected, source);
    if (status !== 'active') return stop(status);
  }
  const started = SOCIAL_CHANNELS.some(channel => selected[channel].attempts > 0 || selected[channel].status === 'published');
  try {
    if (started) {
      job = publicJob({ ...job, socialTitle: selected.bridge.result?.socialTitle });
    } else {
      job = preparePublicationJob(job);
    }
  } catch (error) {
    if (error?.code !== 'social_title_review_required') throw error;
    return stop('title_review_required');
  }

  if (job.socialTitle && selected.bridge.status === 'published' && selected.bridge.result?.socialTitle !== job.socialTitle) {
    nextQueue = validateQueueState({ ...nextQueue, items: nextQueue.items.map(item => item.jobId !== selected.jobId ? item : {
      ...item, bridge: { ...item.bridge, status: 'pending', attempts: 0, result: pendingBridgeMediaResult(item), lastError: null,
        updatedAt: now, lastReset: { at: now, reason: 'social_title_update' } },
    }) });
    selected = findQueueItem(nextQueue, selected.jobId);
  }

  const revisionChanged = selected.contentHash !== job.contentHash
    || selected.dataCommit !== currentSnapshot.commit
    || selected.dataHash !== currentSnapshot.dataHash;
  nextQueue = reservePublicationArtwork(nextQueue, job.id);
  nextQueue = updateQueuedRevision(nextQueue, job, currentSnapshot);
  selected = findQueueItem(nextQueue, selected.jobId);
  const instagramCardUpgrade = needsInstagramBridgeUpgrade(selected);
  nextQueue = invalidateStaleInstagramBridge(nextQueue, selected.jobId, now);
  selected = findQueueItem(nextQueue, selected.jobId);
  if (job.socialTitle && selected.bridge.result?.socialTitle !== job.socialTitle) {
    nextQueue = validateQueueState({ ...nextQueue, items: nextQueue.items.map(item => item.jobId !== job.id ? item : {
      ...item, bridge: { ...item.bridge, result: { ...item.bridge.result, socialTitle: job.socialTitle } },
    }) });
    selected = findQueueItem(nextQueue, selected.jobId);
  }
  if (READY_STATUSES.has(selected.bridge.status)) {
    nextQueue = transitionQueueStage(nextQueue, selected.jobId, 'bridge', 'publishing', { at: now });
    await checkpoint({
      phase: 'intent',
      stage: 'bridge',
      jobId: selected.jobId,
      queueState: nextQueue,
    });
    let bridgeErrorCode = null;
    try {
      const result = await publishBridge({
        job,
        queueItem: findQueueItem(nextQueue, job.id),
        direction: queuedArtworkDirection(nextQueue, job.id),
        snapshot: currentSnapshot,
        reason: instagramCardUpgrade ? 'instagram_card_upgrade' : (revisionChanged ? 'changed' : 'new'),
        checkpointMedia: async (r2Media) => {
          nextQueue = validateQueueState({ ...nextQueue, items: nextQueue.items.map((item) => (
            item.jobId === selected.jobId ? { ...item, r2Media } : item
          )) });
          await checkpoint({ phase: 'media', stage: 'bridge', jobId: selected.jobId, queueState: nextQueue });
        },
      });
      const { r2Media, ...bridgeResult } = result;
      if (r2Media) {
        nextQueue = validateQueueState({ ...nextQueue, items: nextQueue.items.map((item) => (
          item.jobId === selected.jobId ? { ...item, r2Media } : item
        )) });
      }
      const direction = queuedArtworkDirection(nextQueue, job.id);
      const storyMedia = retainedStoryMedia(selected.bridge.result?.storyMediaCandidate, { job, direction, bridge: bridgeResult });
      // Stage receipts merge with their intent for native provider ownership.
      // A rebuilt bridge instead replaces its old media/candidate completely.
      nextQueue = validateQueueState({ ...nextQueue, items: nextQueue.items.map(item => item.jobId !== selected.jobId ? item : {
        ...item, bridge: { ...item.bridge, result: null },
      }) });
      nextQueue = transitionQueueStage(nextQueue, selected.jobId, 'bridge', 'published', {
        at: now, result: { ...bridgeResult, ...storyMedia, visualDirection: direction,
          ...(source.factualVersion === 1 ? { factualDigest: factualDigest(source) } : {}),
          ...(job.socialTitle ? { socialTitle: job.socialTitle } : {}) },
      });
    } catch (error) {
      bridgeErrorCode = safeErrorCode(error, 'bridge');
      nextQueue = transitionQueueStage(nextQueue, selected.jobId, 'bridge', 'retryable', {
        at: now,
        errorCode: bridgeErrorCode,
      });
    }
    await checkpoint({
      phase: bridgeErrorCode === null ? 'receipt' : 'failure',
      stage: 'bridge',
      jobId: selected.jobId,
      queueState: nextQueue,
    });
    if (bridgeErrorCode !== null) {
      return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'bridge_retryable', selectedJobId };
    }
  }

  selected = findQueueItem(nextQueue, selected.jobId);
  if (selected.bridge.status !== 'published') {
    return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'bridge_unavailable', selectedJobId };
  }

  const post = formatSocialPost(job);
  const twitterPost = formatSocialPost(job, { maxGraphemes: TWITTER_POST_MAX_GRAPHEMES });
  const publishers = {
    bluesky: publishBluesky,
    mastodon: publishMastodon,
    twitter: publishTwitter,
    threads: publishThreads,
    instagram: publishInstagram,
    linkedin: publishLinkedIn,
  };
  for (const channel of SOCIAL_CHANNELS) {
    selected = findQueueItem(nextQueue, selected.jobId);
    if (checkSource && READY_STATUSES.has(selected[channel].status)) {
      const status = await checkSource(selected, source);
      if (status !== 'active') return stop(status);
    }
    nextQueue = await publishQueueStage({
      queueState: nextQueue,
      item: selected,
      stage: channel,
      publish: publishers[channel] ?? (async () => {
        throw new Error(`${channel} publisher is unavailable`);
      }),
      post: channel === 'twitter' ? twitterPost : post,
      job,
      now,
      checkpoint,
      intent: channel === 'instagram'
        ? { publicationKind: 'image', canonicalUrl: post.canonicalUrl }
        : undefined,
    });
  }

  selected = findQueueItem(nextQueue, selected.jobId);
  if (isCompletedPublicationQueueItem(selected)) {
    nextPublications = completePublication(nextPublications, selected, now);
    return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'completed', selectedJobId };
  }
  return { queueState: nextQueue, publicationsState: nextPublications, outcome: 'partial', selectedJobId };
}
