/**
 * V05 POST /api/videos/:id/approve
 *
 * Explicitly approves the exact video bytes shown in the player.
 * Contract: { expectedOutputHash, expectedRenderSpecHash, approve: true }
 * Returns: 200 ApprovalView
 * Errors:  VIDEO_NOT_READY, HASH_MISMATCH, IDEMPOTENCY_KEY_REUSED, NOT_FOUND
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
import { approveVideo } from '../../../../../lib/db/repositories/videos';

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

  let body: {
    expectedOutputHash?: unknown;
    expectedRenderSpecHash?: unknown;
    approve?: unknown;
  } = {};
  try {
    body = await req.json();
  } catch {
    return createErrorResponse('INVALID_BODY', 'Request body must be valid JSON.', requestId, 400);
  }

  if (
    typeof body.expectedOutputHash !== 'string' ||
    !body.expectedOutputHash ||
    typeof body.expectedRenderSpecHash !== 'string' ||
    !body.expectedRenderSpecHash ||
    body.approve !== true
  ) {
    return createErrorResponse(
      'VALIDATION_FAILED',
      'expectedOutputHash (string), expectedRenderSpecHash (string), and approve: true are required.',
      requestId,
      400
    );
  }

  const requestHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        expectedOutputHash: body.expectedOutputHash,
        expectedRenderSpecHash: body.expectedRenderSpecHash,
        approve: true,
      })
    )
    .digest('hex');

  const result = await approveVideo({
    ownerId: user.id,
    videoId,
    expectedOutputHash: body.expectedOutputHash,
    expectedRenderSpecHash: body.expectedRenderSpecHash,
    idempotencyKey,
    requestHash,
  });

  if (!result.success) {
    if (result.error === 'NOT_FOUND') {
      return createErrorResponse('NOT_FOUND', result.message, requestId, 404);
    }
    return createErrorResponse(result.error, result.message, requestId, 409);
  }

  return createSuccessResponse(result.approval, requestId);
}
