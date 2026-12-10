/**
 * V02 GET /api/videos/:id
 *
 * Returns a single VideoView for an owner's video.
 */
import { NextRequest } from 'next/server';
import { requireSession } from '../../../../lib/auth/session-guard';
import { createSuccessResponse, createErrorResponse } from '../../../../lib/api';
import { getVideo } from '../../../../lib/db/repositories/videos';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: videoId } = await context.params;

  const video = await getVideo(user.id, videoId);
  if (!video) {
    return createErrorResponse('NOT_FOUND', 'Video not found.', requestId, 404);
  }

  return createSuccessResponse(video, requestId);
}
