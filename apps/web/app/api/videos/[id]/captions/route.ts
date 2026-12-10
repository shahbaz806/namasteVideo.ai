/**
 * V03 GET /api/videos/:id/captions
 * V04 PATCH /api/videos/:id/captions
 *
 * V03 returns the scene caption spans and speech fingerprints for a ready/approved video.
 * V04 validates caption formatting overrides (rejecting semantic changes with
 * CAPTION_MEANING_CHANGE) and launches a caption_render job producing a new VideoDocument
 * while preserving the previous output.
 */
import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import { requireSession } from '../../../../../lib/auth/session-guard';
import {
  createSuccessResponse,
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
import {
  extractCaptionScenes,
  validateCaptionOverrides,
} from '../../../../../lib/captions/revisions';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: videoId } = await context.params;
  const db = await getDb();

  const video = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).findOne({
    _id: videoId,
    ownerId: user.id,
  });
  if (!video) {
    return createErrorResponse('NOT_FOUND', 'Video not found.', requestId, 404);
  }

  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: video.projectId,
    ownerId: user.id,
    deletedAt: null,
  });
  if (!project) {
    return createErrorResponse('NOT_FOUND', 'Video not found.', requestId, 404);
  }

  if (video.state !== 'ready_for_review' && video.state !== 'approved') {
    return createErrorResponse(
      'VIDEO_NOT_READY',
      `Captions are unavailable while video is in state "${video.state}".`,
      requestId,
      409
    );
  }

  const scenes = extractCaptionScenes(video).map((s) => ({
    sceneId: s.sceneId,
    speechFingerprint: s.speechFingerprint,
    captions: s.captions,
  }));

  return createSuccessResponse(
    {
      videoId: video._id,
      renderSpecHash: video.renderSpecHash,
      scenes,
    },
    requestId
  );
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: videoId } = await context.params;

  const ikResult = parseIdempotencyKey(req);
  if (!ikResult.valid) {
    return createErrorResponse('MISSING_IDEMPOTENCY_KEY', ikResult.error!, requestId, 400);
  }
  const idempotencyKey = ikResult.key!;

  let body: { expectedRenderSpecHash?: unknown; overrides?: unknown } = {};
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
  const scope = `${ownerId}:PATCH:/api/videos/${videoId}/captions`;
  const requestHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        expectedRenderSpecHash: body.expectedRenderSpecHash,
        overrides: body.overrides ?? null,
      })
    )
    .digest('hex');

  // 1. Idempotency replay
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

  // 2. Load video & project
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

  if (video.state !== 'ready_for_review' && video.state !== 'approved') {
    return createErrorResponse(
      'VIDEO_NOT_READY',
      `Cannot edit captions while video is in state "${video.state}".`,
      requestId,
      409
    );
  }

  if (video.renderSpecHash !== body.expectedRenderSpecHash) {
    return createErrorResponse(
      'SOURCE_CHANGED',
      'Video render specification has changed. Reload before editing captions.',
      requestId,
      409
    );
  }

  // 3. Validate caption overrides & spoken-meaning guard
  const scenes = extractCaptionScenes(video);
  const validation = validateCaptionOverrides(scenes, body.overrides);
  if (!validation.valid) {
    return createErrorResponse(validation.error, validation.message, requestId, 422);
  }

  // 4. Active slot check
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

  // 5. Create new VideoDocument (preserving previous ready/approved video) + caption_render job
  const newRenderSpec: Record<string, unknown> = {
    ...(video.renderSpec ?? {}),
    captionOverrides: validation.normalizedOverrides,
  };
  const newRenderSpecHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(newRenderSpec))
    .digest('hex');

  const newVideo = await createVideoRecord({
    ownerId,
    projectId: project._id,
    storyboardId: video.storyboardId,
    storyApprovalId: video.storyApprovalId,
    parentVideoId: video._id,
    renderSpec: newRenderSpec,
    renderSpecHash: newRenderSpecHash,
    resolvedVoice: video.resolvedVoice,
    rendererBuildId: video.rendererBuildId,
  });

  const now = new Date();
  const jobId = `job_${crypto.randomBytes(16).toString('hex')}`;
  const sceneIds = scenes.map((s) => s.sceneId);

  const jobDoc: JobDocument = {
    _id: jobId,
    schemaVersion: 1,
    ownerId,
    projectId: project._id,
    type: 'caption_render',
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
      inputHash: newRenderSpecHash,
    },
    inputHash: newRenderSpecHash,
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
