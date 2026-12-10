/**
 * G05 POST /api/videos/:id/regenerate
 *
 * Re-renders a new video version from the same immutable approved inputs
 * (preserving the previous output and requiring a new final approval).
 *
 * Contract: { expectedRenderSpecHash } -> 202 AcceptedOperation
 * Errors:  SOURCE_CHANGED, PROJECT_BUSY, VOICE_UNAVAILABLE, NOT_FOUND
 * K — Idempotency-Key required.
 */
import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import { requireSession } from '../../../../../lib/auth/session-guard';
import {
  createAcceptedResponse,
  createErrorResponse,
  parseIdempotencyKey,
  AcceptedOperation,
} from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db/client';
import {
  COLLECTIONS,
  VideoDocument,
  ProjectDocument,
  JobDocument,
  CommandDocument,
} from '../../../../../lib/db/schema';
import { createVideoRecord } from '../../../../../lib/db/repositories/videos';
import { writeAndDispatch } from '../../../../../lib/outbox/dispatcher';
import { extractCaptionScenes } from '../../../../../lib/captions/revisions';
import { AUDITIONED_VOICES } from '../../../voices/route';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: videoId } = await context.params;

  const ikResult = parseIdempotencyKey(req);
  if (!ikResult.valid) {
    return createErrorResponse('MISSING_IDEMPOTENCY_KEY', ikResult.error!, requestId, 400);
  }
  const idempotencyKey = ikResult.key!;

  let body: { expectedRenderSpecHash?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    return createErrorResponse('INVALID_BODY', 'Request body must be valid JSON.', requestId, 400);
  }

  if (typeof body.expectedRenderSpecHash !== 'string' || !body.expectedRenderSpecHash) {
    return createErrorResponse(
      'VALIDATION_FAILED',
      'expectedRenderSpecHash is required.',
      requestId,
      400
    );
  }

  const db = await getDb();
  const ownerId = user.id;
  const scope = `${ownerId}:POST:/api/videos/${videoId}/regenerate`;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ expectedRenderSpecHash: body.expectedRenderSpecHash }))
    .digest('hex');

  const existingCmd = await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).findOne({
    ownerId,
    scope,
    idempotencyKey,
  });
  if (existingCmd) {
    if (existingCmd.requestHash === requestHash) {
      return createAcceptedResponse(
        existingCmd.responseBody.data as unknown as AcceptedOperation,
        requestId
      );
    }
    return createErrorResponse(
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different request.',
      requestId,
      409
    );
  }

  const video = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).findOne({
    _id: videoId,
    ownerId,
  });
  if (!video) {
    return createErrorResponse('NOT_FOUND', 'Video not found.', requestId, 404);
  }

  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: video.projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) {
    return createErrorResponse('NOT_FOUND', 'Project not found.', requestId, 404);
  }

  if (video.renderSpecHash !== body.expectedRenderSpecHash) {
    return createErrorResponse(
      'SOURCE_CHANGED',
      'Video render specification has changed.',
      requestId,
      409
    );
  }

  const voiceValid = AUDITIONED_VOICES.some((v) => v.preset === video.resolvedVoice.preset);
  if (!voiceValid) {
    return createErrorResponse(
      'VOICE_UNAVAILABLE',
      `Voice preset "${video.resolvedVoice.preset}" is unavailable.`,
      requestId,
      422
    );
  }

  if (project.activeJobId) {
    const activeJob = await db.collection<JobDocument>(COLLECTIONS.JOBS).findOne({
      _id: project.activeJobId,
      ownerId,
    });
    if (activeJob && ['queued', 'running', 'cancel_requested'].includes(activeJob.state)) {
      return createErrorResponse(
        'PROJECT_BUSY',
        'Another job is already active for this project.',
        requestId,
        409
      );
    }
  }

  const newVideo = await createVideoRecord({
    ownerId,
    projectId: project._id,
    storyboardId: video.storyboardId,
    storyApprovalId: video.storyApprovalId,
    parentVideoId: video._id,
    renderSpec: video.renderSpec,
    renderSpecHash: video.renderSpecHash,
    resolvedVoice: video.resolvedVoice,
    rendererBuildId: video.rendererBuildId,
  });

  const sceneIds = extractCaptionScenes(video).map((s) => s.sceneId);
  const now = new Date();
  const jobId = `job_${crypto.randomBytes(16).toString('hex')}`;

  const jobDoc: JobDocument = {
    _id: jobId,
    schemaVersion: 1,
    ownerId,
    projectId: project._id,
    type: 'generation',
    state: 'queued',
    stage: 'queued',
    revision: 1,
    attempt: 1,
    activeSlot: true,
    inputSnapshot: {
      storyboardId: video.storyboardId,
      videoId: newVideo._id,
      parentVideoId: video._id,
      sceneIds,
      voicePreset: video.resolvedVoice.preset,
      inputHash: video.renderSpecHash,
    },
    inputHash: video.renderSpecHash,
    executionAttempt: 1,
    deadlineAt: new Date(now.getTime() + 30 * 60 * 1000),
    progress: { completedScenes: null, totalScenes: sceneIds.length, renderPercent: null },
    result: null,
    error: null,
    inputRequest: null,
    actions: { cancel: true, retry: false, regenerate: false },
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };

  const acceptedOp: AcceptedOperation = {
    jobId,
    resource: { kind: 'video', id: newVideo._id },
    state: 'queued',
    statusUrl: `/api/jobs/${jobId}`,
  };

  const commandDoc: CommandDocument = {
    _id: `cmd_${crypto.randomBytes(16).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    projectId: project._id,
    scope,
    idempotencyKey,
    requestHash,
    state: 'accepted',
    responseStatus: 202,
    responseBody: { data: acceptedOp as unknown as Record<string, unknown> },
    resourceIds: [jobId, newVideo._id, project._id],
    createdAt: now,
    updatedAt: now,
  };

  await db.collection<JobDocument>(COLLECTIONS.JOBS).insertOne(jobDoc);
  await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).insertOne(commandDoc);
  await db
    .collection<ProjectDocument>(COLLECTIONS.PROJECTS)
    .updateOne({ _id: project._id }, { $set: { activeJobId: jobId, updatedAt: now } });

  await writeAndDispatch({
    ownerId,
    projectId: project._id,
    aggregateId: jobId,
    eventType: 'video/generation.requested',
    payloadIds: { jobId, projectId: project._id, ownerId },
  });

  return createAcceptedResponse(acceptedOp, requestId);
}
