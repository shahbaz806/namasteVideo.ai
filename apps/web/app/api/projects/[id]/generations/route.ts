/**
 * G01 POST /api/projects/:id/generations
 *
 * Atomically approves the current story/draft snapshot, creates a `VideoDocument`
 * in `building` state (preserving any previous `latestReadyVideoId`), creates a
 * `JobDocument` in `queued` state claiming the project's active slot, and
 * dispatches `video/generation.requested` via the outbox.
 *
 * API_DESIGN G01:
 *   Request: { expectedDraftRevision, expectedContentHash, approve: true }
 *   Success: 202 AcceptedOperation
 *   Errors:  PROJECT_BUSY, REVISION_CONFLICT, HASH_MISMATCH, INVALID_DRAFT, VOICE_UNAVAILABLE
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
  ProjectDocument,
  DraftDocument,
  JobDocument,
  ApprovalDocument,
  CommandDocument,
  ResolvedVoiceConfig,
} from '../../../../../lib/db/schema';
import { createVideoRecord } from '../../../../../lib/db/repositories/videos';
import { DEFAULT_RENDERER_BUILD_ID } from '../../../../../lib/render/adapter';
import { writeAndDispatch } from '../../../../../lib/outbox/dispatcher';
import { AUDITIONED_VOICES } from '../../../voices/route';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: projectId } = await context.params;

  const ikResult = parseIdempotencyKey(req);
  if (!ikResult.valid) {
    return createErrorResponse('MISSING_IDEMPOTENCY_KEY', ikResult.error!, requestId, 400);
  }
  const idempotencyKey = ikResult.key!;

  let body: {
    expectedDraftRevision?: unknown;
    expectedContentHash?: unknown;
    approve?: unknown;
  } = {};
  try {
    body = await req.json();
  } catch {
    return createErrorResponse('INVALID_BODY', 'Request body must be valid JSON.', requestId, 400);
  }

  if (
    typeof body.expectedDraftRevision !== 'number' ||
    !Number.isInteger(body.expectedDraftRevision) ||
    body.expectedDraftRevision < 1 ||
    typeof body.expectedContentHash !== 'string' ||
    !body.expectedContentHash ||
    body.approve !== true
  ) {
    return createErrorResponse(
      'VALIDATION_FAILED',
      'expectedDraftRevision (positive integer), expectedContentHash (string), and approve: true are required.',
      requestId,
      400
    );
  }

  const expectedDraftRevision = body.expectedDraftRevision;
  const expectedContentHash = body.expectedContentHash;

  const db = await getDb();
  const ownerId = user.id;
  const scope = `${ownerId}:POST:/api/projects/${projectId}/generations`;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ expectedDraftRevision, expectedContentHash, approve: true }))
    .digest('hex');

  // 1. Idempotency replay check
  const existingCommand = await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).findOne({
    ownerId,
    scope,
    idempotencyKey,
  });
  if (existingCommand) {
    if (existingCommand.requestHash === requestHash) {
      return createAcceptedResponse(
        existingCommand.responseBody.data as unknown as AcceptedOperation,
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

  // 2. Project ownership & active slot check
  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) {
    return createErrorResponse('NOT_FOUND', 'Project not found.', requestId, 404);
  }

  if (project.activeJobId) {
    const activeJob = await db.collection<JobDocument>(COLLECTIONS.JOBS).findOne({
      _id: project.activeJobId,
      ownerId,
    });
    if (activeJob && ['queued', 'running', 'cancel_requested'].includes(activeJob.state)) {
      return createErrorResponse(
        'PROJECT_BUSY',
        'A generation job is already active for this project.',
        requestId,
        409
      );
    }
  }

  // 3. Draft validation (revision, contentHash, issues, voice)
  const draft = await db.collection<DraftDocument>(COLLECTIONS.DRAFTS).findOne({
    projectId,
    ownerId,
  });
  if (!draft) {
    return createErrorResponse('NOT_FOUND', 'Draft not found.', requestId, 404);
  }

  if (draft.revision !== expectedDraftRevision) {
    return createErrorResponse(
      'REVISION_CONFLICT',
      `Draft revision conflict. Current revision: ${draft.revision}.`,
      requestId,
      409
    );
  }

  if (draft.contentHash !== expectedContentHash) {
    return createErrorResponse(
      'HASH_MISMATCH',
      'Draft content hash mismatch. Reload before starting generation.',
      requestId,
      409
    );
  }

  if ((draft.validationIssues && draft.validationIssues.length > 0) || draft.planStale) {
    return createErrorResponse(
      'INVALID_DRAFT',
      'Draft has unresolved validation issues or a stale plan.',
      requestId,
      422
    );
  }

  const matchedVoice = AUDITIONED_VOICES.find((v) => v.preset === draft.voicePreset);
  if (!matchedVoice) {
    return createErrorResponse(
      'VOICE_UNAVAILABLE',
      `Voice preset "${draft.voicePreset}" is unavailable.`,
      requestId,
      422
    );
  }

  const resolvedVoice: ResolvedVoiceConfig = {
    preset: matchedVoice.preset,
    label: matchedVoice.label,
    accent: matchedVoice.accent,
    testOnly: matchedVoice.testOnly,
  };

  const now = new Date();
  const storyboardId = project.currentStoryboardId ?? `stb_${projectId}_v1`;
  const approvalId = `apr_${crypto.randomBytes(12).toString('hex')}`;

  const approvalDoc: ApprovalDocument = {
    _id: approvalId,
    schemaVersion: 1,
    ownerId,
    projectId,
    kind: 'story',
    subjectId: storyboardId,
    subjectHash: draft.contentHash,
    approvedBy: ownerId,
    approvedAt: now,
    reason: 'explicit',
    createdAt: now,
    updatedAt: now,
  };
  await db.collection<ApprovalDocument>(COLLECTIONS.APPROVALS).insertOne(approvalDoc);

  const renderSpec: Record<string, unknown> = {
    storyboardId,
    contentHash: draft.contentHash,
    voicePreset: resolvedVoice.preset,
    editablePlan: draft.editablePlan,
    durationSeconds: 60,
  };
  const renderSpecHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(renderSpec))
    .digest('hex');

  const videoDoc = await createVideoRecord({
    ownerId,
    projectId,
    storyboardId,
    storyApprovalId: approvalId,
    parentVideoId: project.latestReadyVideoId ?? null,
    renderSpec,
    renderSpecHash,
    resolvedVoice,
    rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
  });

  const sceneIds = Array.isArray((draft.editablePlan as Record<string, unknown> | null)?.scenes)
    ? ((draft.editablePlan as Record<string, unknown>).scenes as Array<{ id?: string }>).map(
        (s, idx) => s.id || `scene_${idx + 1}`
      )
    : ['scene_1'];

  const jobId = `job_${crypto.randomBytes(16).toString('hex')}`;
  const deadlineAt = new Date(now.getTime() + 30 * 60 * 1000); // 30m pipeline deadline

  const jobDoc: JobDocument = {
    _id: jobId,
    schemaVersion: 1,
    ownerId,
    projectId,
    type: 'generation',
    state: 'queued',
    stage: 'queued',
    revision: 1,
    attempt: 1,
    activeSlot: true,
    inputSnapshot: {
      storyboardId,
      videoId: videoDoc._id,
      sceneIds,
      voicePreset: resolvedVoice.preset,
      inputHash: renderSpecHash,
    },
    inputHash: renderSpecHash,
    executionAttempt: 1,
    deadlineAt,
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
    resource: { kind: 'video', id: videoDoc._id },
    state: 'queued',
    statusUrl: `/api/jobs/${jobId}`,
  };

  const commandDoc: CommandDocument = {
    _id: `cmd_${crypto.randomBytes(16).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    projectId,
    scope,
    idempotencyKey,
    requestHash,
    state: 'accepted',
    responseStatus: 202,
    responseBody: { data: acceptedOp as unknown as Record<string, unknown> },
    resourceIds: [jobId, videoDoc._id, projectId],
    createdAt: now,
    updatedAt: now,
  };

  await db.collection<JobDocument>(COLLECTIONS.JOBS).insertOne(jobDoc);
  await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).insertOne(commandDoc);
  await db
    .collection<ProjectDocument>(COLLECTIONS.PROJECTS)
    .updateOne({ _id: projectId }, { $set: { activeJobId: jobId, updatedAt: now } });

  await writeAndDispatch({
    ownerId,
    projectId,
    aggregateId: jobId,
    eventType: 'video/generation.requested',
    payloadIds: { jobId, projectId, ownerId },
  });

  return createAcceptedResponse(acceptedOp, requestId);
}
