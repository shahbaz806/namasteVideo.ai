/**
 * F15 — Video review, approval and download UI tests.
 *
 * Covers:
 * 1. V05 POST /api/videos/:id/approve validation & VIDEO_NOT_READY guard
 * 2. V05 HASH_MISMATCH guard on stale outputHash / renderSpecHash
 * 3. V05 exact-version approval: ApprovalDocument + subjectHash + selectedVideoId + idempotency replay
 * 4. V05 cross-user ownership isolation
 * 5. V06 preview & download grants on ready_for_review video (download allowed before approval)
 * 6. /projects/[id]/video page metadata & rendering contract
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { provisionUser } from '../apps/web/lib/auth/admission';
import { getDb, closeMongoClient } from '../apps/web/lib/db/client';
import { COLLECTIONS, ProjectDocument } from '../apps/web/lib/db/schema';
import { POST as createProjectRoute } from '../apps/web/app/api/projects/route';
import { POST as approveVideoRoute } from '../apps/web/app/api/videos/[id]/approve/route';
import { POST as assetAccessRoute } from '../apps/web/app/api/assets/[id]/access/route';
import { LocalRenderAdapter, DEFAULT_RENDERER_BUILD_ID } from '../apps/web/lib/render/adapter';
import { MemoryStorageAdapter } from '../apps/web/lib/storage/r2';
import { newAttemptId } from '../apps/web/lib/render/slots';
import {
  createVideoRecord,
  transitionVideoReady,
  getVideo,
} from '../apps/web/lib/db/repositories/videos';
import { metadata as videoPageMetadata } from '../apps/web/app/projects/[id]/video/page';

let userA: { id: string; email: string };
let userB: { id: string; email: string };
let projectIdA: string;

function randomIdempKey() {
  return `idemp_${crypto.randomUUID()}`;
}

describe('F15: Video Review, Approval & Download', () => {
  before(async () => {
    await getDb();
    const ts = Date.now();

    const provA = await provisionUser({
      email: `f15-user-a-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F15 User A',
      operatorRef: 'test-runner',
    });
    userA = { id: provA.userId, email: provA.email };

    const provB = await provisionUser({
      email: `f15-user-b-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F15 User B',
      operatorRef: 'test-runner',
    });
    userB = { id: provB.userId, email: provB.email };

    const resA = await createProjectRoute(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ title: 'F15 Video Review Project' }),
      })
    );
    assert.equal(resA.status, 201);
    projectIdA = (await resA.json()).data.id;
  });

  after(async () => {
    await closeMongoClient();
  });

  it('1. V05 rejects approval on building video with 409 VIDEO_NOT_READY', async () => {
    const buildingVideo = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_building',
      storyApprovalId: 'apr_story_1',
      renderSpec: { v: 1 },
      renderSpecHash: 'spec_hash_building',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });

    const res = await approveVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${buildingVideo._id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedOutputHash: 'some_output_hash',
          expectedRenderSpecHash: 'spec_hash_building',
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: buildingVideo._id }) }
    );
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'VIDEO_NOT_READY');
  });

  it('2. V05 rejects HASH_MISMATCH, then approves exact ready_for_review version & replays idempotently', async () => {
    const db = await getDb();
    const adapter = new LocalRenderAdapter();
    const storage = new MemoryStorageAdapter();
    const attemptId = newAttemptId();

    const video = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_ready',
      storyApprovalId: 'apr_story_2',
      renderSpec: { storyboardId: 'stb_ready', durationSeconds: 30 },
      renderSpecHash: 'spec_hash_ready_1',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });

    const startRes = await adapter.start({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      jobId: 'job_f15_1',
      attemptId,
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
      renderSpec: video.renderSpec,
      storage,
    });
    await adapter.status({
      attemptId,
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      jobId: 'job_f15_1',
      sandboxId: startRes.sandboxId,
      commandId: startRes.commandId,
      resultManifestKey: startRes.resultManifestKey,
    });
    const collected = await adapter.collect({
      attemptId,
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      jobId: 'job_f15_1',
      sandboxId: startRes.sandboxId,
      commandId: startRes.commandId,
      resultManifestKey: startRes.resultManifestKey,
    });

    await transitionVideoReady({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      outputAssetId: collected.outputAssetId,
      outputHash: collected.sha256,
      durationSeconds: collected.durationSeconds,
      qa: collected.qa,
    });

    // V06 preview & download grants work on ready_for_review BEFORE approval
    const previewRes = await assetAccessRoute(
      new NextRequest(`http://localhost:3000/api/assets/${collected.outputAssetId}/access`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ purpose: 'preview' }),
      }),
      { params: Promise.resolve({ id: collected.outputAssetId }) }
    );
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.ok((previewJson.data?.url ?? previewJson.url).startsWith('/api/media/'));

    const downloadRes = await assetAccessRoute(
      new NextRequest(`http://localhost:3000/api/assets/${collected.outputAssetId}/access`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ purpose: 'download' }),
      }),
      { params: Promise.resolve({ id: collected.outputAssetId }) }
    );
    assert.equal(downloadRes.status, 200);

    // HASH_MISMATCH check
    const mismatchRes = await approveVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedOutputHash: 'wrong_output_hash',
          expectedRenderSpecHash: video.renderSpecHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(mismatchRes.status, 409);
    assert.equal((await mismatchRes.json()).error.code, 'HASH_MISMATCH');

    // Cross-user isolation: User B gets 404
    const crossUserRes = await approveVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userB.id,
        },
        body: JSON.stringify({
          expectedOutputHash: collected.sha256,
          expectedRenderSpecHash: video.renderSpecHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(crossUserRes.status, 404);

    // Exact-version approval
    const approveKey = randomIdempKey();
    const approveRes = await approveVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': approveKey,
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedOutputHash: collected.sha256,
          expectedRenderSpecHash: video.renderSpecHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(approveRes.status, 200);
    const approvalJson = await approveRes.json();
    assert.equal(approvalJson.data.kind, 'video');
    assert.equal(approvalJson.data.subjectId, video._id);

    const expectedSubjectHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ outputHash: collected.sha256, renderSpecHash: video.renderSpecHash }))
      .digest('hex');
    assert.equal(approvalJson.data.subjectHash, expectedSubjectHash);

    const approvedVideo = await getVideo(userA.id, video._id);
    assert.equal(approvedVideo?.state, 'approved');
    assert.equal(approvedVideo?.approvalId, approvalJson.data.id);

    const proj = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({ _id: projectIdA });
    assert.equal(proj?.selectedVideoId, video._id);

    // Idempotency replay returns identical approval
    const replayRes = await approveVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/approve`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': approveKey,
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedOutputHash: collected.sha256,
          expectedRenderSpecHash: video.renderSpecHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(replayRes.status, 200);
    assert.equal((await replayRes.json()).data.id, approvalJson.data.id);
  });

  it('3. Video review page carries noindex metadata', () => {
    assert.deepEqual(videoPageMetadata.robots, { index: false, follow: false });
  });
});
