/**
 * V01 GET /api/projects/:id/videos
 *
 * Lists VideoView records for an owner's project, newest first.
 */
import { NextRequest } from 'next/server';
import { requireSession } from '../../../../../lib/auth/session-guard';
import { createListResponse, createErrorResponse } from '../../../../../lib/api';
import { listProjectVideos } from '../../../../../lib/db/repositories/videos';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, context: RouteContext) {
  const auth = await requireSession(req);
  if (auth.errorResponse) return auth.errorResponse;

  const { user, requestId } = auth;
  const { id: projectId } = await context.params;

  const limitParam = Number(req.nextUrl.searchParams.get('limit') || '20');
  const limit = Number.isFinite(limitParam) ? limitParam : 20;

  const result = await listProjectVideos(user.id, projectId, limit);
  if (!result) {
    return createErrorResponse('NOT_FOUND', 'Project not found.', requestId, 404);
  }

  return createListResponse(
    result.items,
    { nextCursor: null, hasMore: result.hasMore },
    requestId
  );
}
