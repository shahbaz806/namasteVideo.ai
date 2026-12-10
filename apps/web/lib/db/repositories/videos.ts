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
