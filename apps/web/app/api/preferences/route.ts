/**
 * P08 GET /api/preferences
 * P09 PATCH /api/preferences
 *
 * Manages personal workspace defaults (IANA timezone and future-project voicePreset).
 * Updating defaultVoicePreset affects future projects only.
 */
import { NextRequest } from 'next/server';
import { requireSession } from '../../../lib/auth/session-guard';
import { createSuccessResponse, createErrorResponse } from '../../../lib/api';
import {
  getOrCreatePreferences,
  updatePreferences,
} from '../../../lib/db/repositories/preferences';

export async function GET(req: NextRequest) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const prefs = await getOrCreatePreferences(user.id);
  return createSuccessResponse(prefs, requestId);
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;

  let body: {
    expectedRevision?: unknown;
    timezone?: unknown;
    defaultVoicePreset?: unknown;
  } = {};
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

  const result = await updatePreferences({
    ownerId: user.id,
    expectedRevision: body.expectedRevision,
    timezone: body.timezone,
    defaultVoicePreset: body.defaultVoicePreset,
  });

  if (!result.success) {
    if (result.error === 'REVISION_CONFLICT') {
      return createErrorResponse('REVISION_CONFLICT', result.message, requestId, 409, {
        details: { currentRevision: result.currentRevision },
      });
    }
    return createErrorResponse(result.error, result.message, requestId, 422);
  }

  return createSuccessResponse(result.preferences, requestId);
}
