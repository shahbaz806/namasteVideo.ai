/**
 * G04 POST /api/jobs/:id/retry
 *
 * Retry a failed generation job on its unchanged input snapshot.
 * - Only `failed` jobs with `actions.retry === true` (or retryable error) can be retried.
 * - If any stage is in `outcome_unknown`, `acknowledgePossibleProviderRepeat: true` is required
 *   (otherwise 409 REPEAT_ACK_REQUIRED).
 * - Enforces project active slot (409 PROJECT_BUSY if another job is active).
 * - Increments `revision`, `attempt`, and `executionAttempt`, re-claims `activeSlot: true`,
 *   clears terminal `error`/`result`/`finishedAt`, and dispatches via outbox.
 *
 * API_DESIGN G04: {expectedRevision, acknowledgePossibleProviderRepeat?: boolean}
 *   → 202 AcceptedOperation | JOB_NOT_RETRYABLE | PROJECT_BUSY | REVISION_CONFLICT | REPEAT_ACK_REQUIRED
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
  JobDocument,
  JobStageDocument,
  ProjectDocument,
  CommandDocument,
} from '../../../../../lib/db/schema';
import { writeAndDispatch } from '../../../../../lib/outbox/dispatcher';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: jobId } = await context.params;

  const ikResult = parseIdempotencyKey(req);
  if (!ikResult.valid) {
    return createErrorResponse('MISSING_IDEMPOTENCY_KEY', ikResult.error!, requestId, 400);
  }
  const idempotencyKey = ikResult.key!;

  let body: { expectedRevision?: unknown; acknowledgePossibleProviderRepeat?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    return createErrorResponse('INVALID_BODY', 'Request body must be valid JSON.', requestId, 400);
  }

  if (
    typeof body.expectedRevision !== 'number' ||
    !Number.isInteger(body.expectedRevision) ||
    body.expectedRevision < 1
  ) {
    return createErrorResponse(
      'VALIDATION_FAILED',
      'expectedRevision must be a positive integer.',
      requestId,
      400
    );
  }
  const expectedRevision = body.expectedRevision;
  const acknowledgeRepeat = body.acknowledgePossibleProviderRepeat === true;

  const db = await getDb();
  const ownerId = user.id;
  const scope = `${ownerId}:POST:/api/jobs/${jobId}/retry`;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ expectedRevision, acknowledgePossibleProviderRepeat: acknowledgeRepeat }))
    .digest('hex');

  // Idempotency replay check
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

  const job = await db.collection<JobDocument>(COLLECTIONS.JOBS).findOne({ _id: jobId, ownerId });
  if (!job) {
    return createErrorResponse('NOT_FOUND', 'Job not found.', requestId, 404);
  }

  if (job.revision !== expectedRevision) {
    return createErrorResponse(
      'REVISION_CONFLICT',
      `Job revision conflict. Current revision: ${job.revision}.`,
      requestId,
      409
    );
  }

  if (job.state !== 'failed' || job.type === 'cleanup') {
    return createErrorResponse(
      'JOB_NOT_RETRYABLE',
      `Job in state "${job.state}" cannot be retried.`,
      requestId,
      409
    );
  }

  // Check for ambiguous provider outcome in stages
  const unknownStage = await db.collection<JobStageDocument>(COLLECTIONS.JOB_STAGES).findOne({
    jobId,
    ownerId,
    state: 'outcome_unknown',
  });
  if (unknownStage && !acknowledgeRepeat) {
    return createErrorResponse(
      'REPEAT_ACK_REQUIRED',
      'A previous provider request had an unknown outcome. Confirm acknowledgePossibleProviderRepeat: true to retry.',
      requestId,
      409
    );
  }

  // Verify project exists and slot is free
  const project = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({
    _id: job.projectId,
    ownerId,
    deletedAt: null,
  });
  if (!project) {
    return createErrorResponse('NOT_FOUND', 'Project not found.', requestId, 404);
  }

  if (project.activeJobId && project.activeJobId !== jobId) {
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

  const now = new Date();
  const deadlineAt = new Date(now.getTime() + 60 * 60 * 1000);

  const updateRes = await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
    { _id: jobId, ownerId, revision: expectedRevision, state: 'failed' },
    {
      $set: {
        state: 'queued',
        stage: 'queued',
        activeSlot: true,
        error: null,
        result: null,
        finishedAt: null,
        deadlineAt,
        updatedAt: now,
        actions: { cancel: true, retry: false, regenerate: false },
      },
      $unset: { cancellationRequestedAt: '' },
      $inc: { revision: 1, attempt: 1, executionAttempt: 1 },
    }
  );

  if (updateRes.modifiedCount === 0) {
    return createErrorResponse('REVISION_CONFLICT', 'Job state changed concurrently.', requestId, 409);
  }

  await db
    .collection<ProjectDocument>(COLLECTIONS.PROJECTS)
    .updateOne({ _id: job.projectId }, { $set: { activeJobId: jobId, updatedAt: now } });

  const acceptedOp: AcceptedOperation = {
    jobId,
    resource: { kind: job.type, id: job.projectId },
    state: 'queued',
    statusUrl: `/api/jobs/${jobId}`,
  };

  const commandDoc: CommandDocument = {
    _id: `cmd_${crypto.randomBytes(16).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    projectId: job.projectId,
    scope,
    idempotencyKey,
    requestHash,
    state: 'accepted',
    responseStatus: 202,
    responseBody: { data: acceptedOp as unknown as Record<string, unknown> },
    resourceIds: [jobId, job.projectId],
    createdAt: now,
    updatedAt: now,
  };
  await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).insertOne(commandDoc);

  await writeAndDispatch({
    ownerId,
    projectId: job.projectId,
    aggregateId: jobId,
    eventType: 'video/generation.requested',
    payloadIds: { jobId, projectId: job.projectId, ownerId },
  });

  return createAcceptedResponse(acceptedOp, requestId);
}
