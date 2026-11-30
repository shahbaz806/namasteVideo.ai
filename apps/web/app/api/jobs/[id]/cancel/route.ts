/**
 * G03 POST /api/jobs/:id/cancel
 *
 * Cancel a running or queued generation job.
 * - queued jobs are cancelled immediately (no active Inngest step).
 * - running jobs are set to cancel_requested; Inngest polls and resolves.
 *
 * API_DESIGN G03: {expectedRevision} → 200 JobView | REVISION_CONFLICT | JOB_TERMINAL
 *
 * Idempotency: repeating the original accepted cancel request with the same
 * Idempotency-Key returns the recorded response (via commands collection).
 * K — Idempotency-Key required.
 */
import { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import { requireSession } from '../../../../../lib/auth/session-guard';
import {
  createSuccessResponse,
  createErrorResponse,
  parseIdempotencyKey,
} from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db/client';
import {
  COLLECTIONS,
  JobDocument,
  JobState,
  CommandDocument,
} from '../../../../../lib/db/schema';
import { toJobView } from '../../../../../lib/db/repositories/jobs';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const TERMINAL_STATES: JobState[] = ['cancelled', 'succeeded', 'failed', 'needs_input'];
const CANCELLABLE_STATES: JobState[] = ['queued', 'running', 'cancel_requested'];

export async function POST(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: jobId } = await context.params;

  // Parse idempotency key
  const ikResult = parseIdempotencyKey(req);
  if (!ikResult.valid) {
    return createErrorResponse('MISSING_IDEMPOTENCY_KEY', ikResult.error!, requestId, 400);
  }
  const idempotencyKey = ikResult.key!;

  // Parse body
  let body: { expectedRevision?: unknown } = {};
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
  const expectedRevision = body.expectedRevision as number;

  const db = await getDb();
  const ownerId = user.id;
  const scope = `${ownerId}:POST:/api/jobs/${jobId}/cancel`;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ expectedRevision }))
    .digest('hex');

  // Idempotency replay check
  const existingCommand = await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).findOne({
    ownerId,
    scope,
    idempotencyKey,
  });
  if (existingCommand) {
    if (existingCommand.requestHash === requestHash) {
      // Find the job and return current view
      const job = await db
        .collection<JobDocument>(COLLECTIONS.JOBS)
        .findOne({ _id: jobId, ownerId });
      if (!job) {
        return createErrorResponse('NOT_FOUND', 'Job not found.', requestId, 404);
      }
      return createSuccessResponse(toJobView(job), requestId);
    }
    return createErrorResponse(
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was used for a different request.',
      requestId,
      409
    );
  }

  // Load job with ownership check
  const job = await db
    .collection<JobDocument>(COLLECTIONS.JOBS)
    .findOne({ _id: jobId, ownerId });

  if (!job) {
    return createErrorResponse('NOT_FOUND', 'Job not found.', requestId, 404);
  }

  // Cleanup jobs cannot be cancelled by users (API_DESIGN §7)
  if (job.type === 'cleanup') {
    return createErrorResponse(
      'JOB_TERMINAL',
      'Cleanup jobs cannot be cancelled.',
      requestId,
      409
    );
  }

  // Reject if already terminal
  if (TERMINAL_STATES.includes(job.state)) {
    return createErrorResponse(
      'JOB_TERMINAL',
      `Job is already in terminal state: ${job.state}. Cannot cancel.`,
      requestId,
      409
    );
  }

  // Revision CAS guard
  if (job.revision !== expectedRevision) {
    return createErrorResponse(
      'REVISION_CONFLICT',
      `Job revision conflict. Current revision: ${job.revision}.`,
      requestId,
      409
    );
  }

  if (!CANCELLABLE_STATES.includes(job.state)) {
    return createErrorResponse(
      'JOB_TERMINAL',
      `Job cannot be cancelled in state: ${job.state}.`,
      requestId,
      409
    );
  }

  const now = new Date();

  if (job.state === 'queued') {
    // Immediate cancellation — no active Inngest execution
    await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
      { _id: jobId, revision: expectedRevision },
      {
        $set: {
          state: 'cancelled',
          finishedAt: now,
          updatedAt: now,
          cancellationRequestedAt: now,
          actions: { cancel: false, retry: false, regenerate: true },
        },
        $unset: { activeSlot: '' },
        $inc: { revision: 1 },
      }
    );
  } else {
    // running / cancel_requested — signal for Inngest to pick up
    await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
      { _id: jobId, revision: expectedRevision },
      {
        $set: {
          state: 'cancel_requested',
          cancellationRequestedAt: now,
          updatedAt: now,
          actions: { cancel: false, retry: false, regenerate: false },
        },
        $inc: { revision: 1 },
      }
    );
  }

  // Reload for response
  const updatedJob = await db
    .collection<JobDocument>(COLLECTIONS.JOBS)
    .findOne({ _id: jobId, ownerId });

  if (!updatedJob) {
    return createErrorResponse('NOT_FOUND', 'Job not found after update.', requestId, 404);
  }

  const jobView = toJobView(updatedJob);

  // Record idempotency receipt
  const commandDoc: CommandDocument = {
    _id: `cmd_${crypto.randomBytes(16).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    projectId: job.projectId,
    scope,
    idempotencyKey,
    requestHash,
    state: 'accepted',
    responseStatus: 200,
    responseBody: { data: jobView as unknown as Record<string, unknown> },
    resourceIds: [jobId],
    createdAt: now,
    updatedAt: now,
  };
  await db.collection<CommandDocument>(COLLECTIONS.COMMANDS).insertOne(commandDoc);

  return createSuccessResponse(jobView, requestId);
}
