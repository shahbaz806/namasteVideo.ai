/**
 * Videos repository (videos & renderAttempts collections).
 *
 * Implements V01/V02 read views and conditional state transitions:
 *   building -> validating -> ready_for_review | failed
 *
 * Key invariant (F14):
 * - A failed or cancelled new render never overwrites `project.latestReadyVideoId`
 *   or mutates any previous `ready_for_review` / `approved` video document.
 */
import crypto from 'node:crypto';
import { getDb } from '../client';
import {
  COLLECTIONS,
  ProjectDocument,
  VideoDocument,
  ApprovalDocument,
  CommandDocument,
  VideoQaResult,
  ResolvedVoiceConfig,
} from '../schema';

export interface VideoView {
  id: string;
  projectId: string;
  storyboardId: string;
  parentVideoId: string | null;
  state: 'building' | 'validating' | 'ready_for_review' | 'approved' | 'failed';
  renderSpecHash: string;
  outputHash: string | null;
  outputAssetId: string | null;
  durationSeconds: number | null;
  width: 1080;
  height: 1920;
  fps: 30;
  voice: ResolvedVoiceConfig;
  qa: VideoQaResult | null;
  approvalId: string | null;
  createdAt: string;
}

export function toVideoView(doc: VideoDocument): VideoView {
  return {
    id: doc._id,
    projectId: doc.projectId,
    storyboardId: doc.storyboardId,
    parentVideoId: doc.parentVideoId ?? null,
    state: doc.state,
    renderSpecHash: doc.renderSpecHash,
    outputHash: doc.outputHash ?? null,
    outputAssetId: doc.outputAssetId ?? null,
    durationSeconds: doc.durationSeconds ?? null,
    width: doc.width ?? 1080,
    height: doc.height ?? 1920,
    fps: doc.fps ?? 30,
    voice: doc.resolvedVoice,
    qa: doc.qa ?? null,
    approvalId: doc.finalApprovalId ?? null,
    createdAt:
      doc.createdAt instanceof Date
        ? doc.createdAt.toISOString()
        : new Date(doc.createdAt).toISOString(),
  };
}

export async function createVideoRecord(params: {
  ownerId: string;
  projectId: string;
  storyboardId: string;
  storyApprovalId: string;
  parentVideoId?: string | null;
  renderSpec: Record<string, unknown>;
  renderSpecHash: string;
  resolvedVoice: ResolvedVoiceConfig;
  rendererBuildId: string;
}): Promise<VideoDocument> {
  const db = await getDb();
  const now = new Date();
  const videoId = `vid_${crypto.randomBytes(12).toString('hex')}`;

  const doc: VideoDocument = {
    _id: videoId,
    schemaVersion: 1,
    ownerId: params.ownerId,
    projectId: params.projectId,
    storyboardId: params.storyboardId,
    storyApprovalId: params.storyApprovalId,
    parentVideoId: params.parentVideoId ?? null,
    renderSpec: params.renderSpec,
    renderSpecHash: params.renderSpecHash,
    state: 'building',
    timelineAssetId: null,
    outputAssetId: null,
    outputHash: null,
    durationSeconds: null,
    width: 1080,
    height: 1920,
    fps: 30,
    qa: null,
    resolvedVoice: params.resolvedVoice,
    rendererBuildId: params.rendererBuildId,
    finalApprovalId: null,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).insertOne(doc);
  return doc;
}

export async function getVideo(ownerId: string, videoId: string): Promise<VideoView | null> {
  const db = await getDb();
  const projectExists = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).findOne({
    _id: videoId,
    ownerId,
  });
  if (!projectExists) return null;

  // Exclude videos of soft-deleted projects
  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: projectExists.projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) return null;

  return toVideoView(projectExists);
}

export async function listProjectVideos(
  ownerId: string,
  projectId: string,
  limit = 20
): Promise<{ items: VideoView[]; hasMore: boolean } | null> {
  const db = await getDb();
  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) return null;

  const safeLimit = Math.max(1, Math.min(50, limit));
  const docs = await db
    .collection<VideoDocument>(COLLECTIONS.VIDEOS)
    .find({ ownerId, projectId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(safeLimit + 1)
    .toArray();

  const hasMore = docs.length > safeLimit;
  const items = docs.slice(0, safeLimit).map(toVideoView);
  return { items, hasMore };
}

/**
 * Commit a validated video output as ready_for_review and update project.latestReadyVideoId.
 * Previous video documents remain untouched in `videos` for version history & fallback.
 */
export async function transitionVideoReady(params: {
  ownerId: string;
  projectId: string;
  videoId: string;
  outputAssetId: string;
  outputHash: string;
  durationSeconds: number;
  qa: VideoQaResult;
}): Promise<boolean> {
  const db = await getDb();
  const now = new Date();

  const res = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).updateOne(
    {
      _id: params.videoId,
      ownerId: params.ownerId,
      projectId: params.projectId,
      state: { $in: ['building', 'validating'] },
    },
    {
      $set: {
        state: 'ready_for_review',
        outputAssetId: params.outputAssetId,
        outputHash: params.outputHash,
        durationSeconds: params.durationSeconds,
        qa: params.qa,
        updatedAt: now,
      },
    }
  );

  if (res.modifiedCount === 0) return false;

  await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).updateOne(
    { _id: params.projectId, ownerId: params.ownerId, deletedAt: null },
    {
      $set: {
        latestReadyVideoId: params.videoId,
        'flags.ready': true,
        updatedAt: now,
      },
    }
  );

  return true;
}

/**
 * Mark a building/validating video as failed. Does NOT alter project.latestReadyVideoId.
 */
export async function markVideoFailed(ownerId: string, videoId: string): Promise<void> {
  const db = await getDb();
  await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).updateOne(
    { _id: videoId, ownerId, state: { $in: ['building', 'validating'] } },
    { $set: { state: 'failed', updatedAt: new Date() } }
  );
}


export interface ApprovalView {
  id: string;
  kind: 'story' | 'video';
  subjectId: string;
  subjectHash: string;
  approvedAt: string;
  reason: 'explicit' | 'visual_inheritance' | 'voice_change_confirmation';
}

export type ApproveVideoResult =
  | { success: true; replayed: boolean; approval: ApprovalView; video: VideoView }
  | {
      success: false;
      error: 'NOT_FOUND' | 'VIDEO_NOT_READY' | 'HASH_MISMATCH' | 'IDEMPOTENCY_KEY_REUSED';
      message: string;
    };

/**
 * V05: Explicitly approve an exact ready_for_review video version.
 * Subject hash is SHA-256 of canonical `{ outputHash, renderSpecHash }`.
 */
export async function approveVideo(params: {
  ownerId: string;
  videoId: string;
  expectedOutputHash: string;
  expectedRenderSpecHash: string;
  idempotencyKey: string;
  requestHash: string;
}): Promise<ApproveVideoResult> {
  const {
    ownerId,
    videoId,
    expectedOutputHash,
    expectedRenderSpecHash,
    idempotencyKey,
    requestHash,
  } = params;

  const db = await getDb();
  const scope = `${ownerId}:POST:/api/videos/${videoId}/approve`;

  const existingCmd = await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).findOne({
    ownerId,
    scope,
    idempotencyKey,
  });
  if (existingCmd) {
    if (existingCmd.requestHash === requestHash) {
      const video = await getVideo(ownerId, videoId);
      return {
        success: true,
        replayed: true,
        approval: (existingCmd.responseBody as { data: ApprovalView }).data,
        video: video!,
      };
    }
    return {
      success: false,
      error: 'IDEMPOTENCY_KEY_REUSED',
      message: 'This Idempotency-Key was already used for a different request.',
    };
  }

  const videoDoc = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).findOne({
    _id: videoId,
    ownerId,
  });
  if (!videoDoc) {
    return { success: false, error: 'NOT_FOUND', message: 'Video not found.' };
  }

  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: videoDoc.projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) {
    return { success: false, error: 'NOT_FOUND', message: 'Project not found.' };
  }

  if (videoDoc.state !== 'ready_for_review' && videoDoc.state !== 'approved') {
    return {
      success: false,
      error: 'VIDEO_NOT_READY',
      message: `Video in state "${videoDoc.state}" cannot be approved.`,
    };
  }

  if (
    videoDoc.outputHash !== expectedOutputHash ||
    videoDoc.renderSpecHash !== expectedRenderSpecHash
  ) {
    return {
      success: false,
      error: 'HASH_MISMATCH',
      message: 'Video output or render spec hash does not match the inspected version.',
    };
  }

  // If already approved with matching hashes, return existing approval idempotently
  if (videoDoc.state === 'approved' && videoDoc.finalApprovalId) {
    const existingApproval = await db.collection<ApprovalDocument>(COLLECTIONS.APPROVALS).findOne({
      _id: videoDoc.finalApprovalId,
      ownerId,
    });
    if (existingApproval) {
      const approvalView: ApprovalView = {
        id: existingApproval._id,
        kind: 'video',
        subjectId: videoId,
        subjectHash: existingApproval.subjectHash,
        approvedAt:
          existingApproval.approvedAt instanceof Date
            ? existingApproval.approvedAt.toISOString()
            : new Date(existingApproval.approvedAt).toISOString(),
        reason: 'explicit',
      };
      return { success: true, replayed: true, approval: approvalView, video: toVideoView(videoDoc) };
    }
  }

  const now = new Date();
  const subjectHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ outputHash: expectedOutputHash, renderSpecHash: expectedRenderSpecHash }))
    .digest('hex');

  const approvalId = `apr_${crypto.randomBytes(12).toString('hex')}`;
  await db.collection<ApprovalDocument>(COLLECTIONS.APPROVALS).insertOne({
    _id: approvalId,
    schemaVersion: 1,
    ownerId,
    projectId: videoDoc.projectId,
    kind: 'video',
    subjectId: videoId,
    subjectHash,
    approvedBy: ownerId,
    approvedAt: now,
    reason: 'explicit',
    createdAt: now,
    updatedAt: now,
  });

  await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).updateOne(
    { _id: videoId, ownerId, state: 'ready_for_review' },
    {
      $set: {
        state: 'approved',
        finalApprovalId: approvalId,
        updatedAt: now,
      },
    }
  );

  await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).updateOne(
    { _id: videoDoc.projectId, ownerId },
    { $set: { selectedVideoId: videoId, updatedAt: now } }
  );

  const approvalView: ApprovalView = {
    id: approvalId,
    kind: 'video',
    subjectId: videoId,
    subjectHash,
    approvedAt: now.toISOString(),
    reason: 'explicit',
  };

  await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).insertOne({
    _id: `cmd_${crypto.randomBytes(16).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    projectId: videoDoc.projectId,
    scope,
    idempotencyKey,
    requestHash,
    state: 'accepted',
    responseStatus: 200,
    responseBody: { data: approvalView as unknown as Record<string, unknown> },
    resourceIds: [approvalId, videoId, videoDoc.projectId],
    createdAt: now,
    updatedAt: now,
  });

  const updatedVideo = await getVideo(ownerId, videoId);
  return {
    success: true,
    replayed: false,
    approval: approvalView,
    video: updatedVideo!,
  };
}
