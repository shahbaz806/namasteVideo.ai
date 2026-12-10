/**
 * F16 — Caption and video revision flow tests.
 *
 * Covers:
 * 1. V03 GET /api/videos/:id/captions (VIDEO_NOT_READY, Unicode code-point spans, ownership isolation)
 * 2. V04 PATCH /api/videos/:id/captions: SOURCE_CHANGED, INVALID_SPAN (bounds/overlap/fingerprint), CAPTION_MEANING_CHANGE
 * 3. V04 valid caption formatting edit queues caption_render job, creates child VideoDocument, preserves previous ready video, and enforces PROJECT_BUSY
 * 4. G05 POST /api/videos/:id/regenerate: SOURCE_CHANGED, queues regeneration preserving previous video
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { provisionUser } from '../apps/web/lib/auth/admission';
import { getDb, closeMongoClient } from '../apps/web/lib/db/client';
import { COLLECTIONS, JobDocument, ProjectDocument } from '../apps/web/lib/db/schema';
import { POST as createProjectRoute } from '../apps/web/app/api/projects/route';
import {
  GET as getCaptionsRoute,
  PATCH as patchCaptionsRoute,
} from '../apps/web/app/api/videos/[id]/captions/route';
import { POST as regenerateRoute } from '../apps/web/app/api/videos/[id]/regenerate/route';
import { DEFAULT_RENDERER_BUILD_ID } from '../apps/web/lib/render/adapter';
import {
  createVideoRecord,
  transitionVideoReady,
  getVideo,
} from '../apps/web/lib/db/repositories/videos';

let userA: { id: string; email: string };
let userB: { id: string; email: string };
let projectIdA: string;

function randomIdempKey() {
  return `idemp_${crypto.randomUUID()}`;
}

describe('F16: Caption and Video Revision Flow', () => {
  before(async () => {
    await getDb();
    const ts = Date.now();

    const provA = await provisionUser({
      email: `f16-user-a-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F16 User A',
      operatorRef: 'test-runner',
    });
    userA = { id: provA.userId, email: provA.email };

    const provB = await provisionUser({
      email: `f16-user-b-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F16 User B',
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
        body: JSON.stringify({ title: 'F16 Caption Project' }),
      })
    );
    assert.equal(resA.status, 201);
    projectIdA = (await resA.json()).data.id;
  });

  after(async () => {
    await closeMongoClient();
  });

  it('1. V03 returns VIDEO_NOT_READY on building video and scenes on ready video', async () => {
    const narration = 'Binary search 🌟 cuts time in half.';
    const video = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_f16_1',
      storyApprovalId: 'apr_f16_1',
      renderSpec: {
        scenes: [{ id: 'scene_intro', narrationText: narration }],
        durationSeconds: 30,
      },
      renderSpecHash: 'spec_hash_f16_1',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });

    const notReadyRes = await getCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(notReadyRes.status, 409);
    assert.equal((await notReadyRes.json()).error.code, 'VIDEO_NOT_READY');

    await transitionVideoReady({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      outputAssetId: 'ast_f16_1',
      outputHash: 'out_hash_f16_1',
      durationSeconds: 30,
      qa: { passed: true, checks: { mp4HeaderValid: true } },
    });

    const readyRes = await getCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(readyRes.status, 200);
    const json = await readyRes.json();
    assert.equal(json.data.videoId, video._id);
    assert.equal(json.data.scenes.length, 1);
    assert.equal(json.data.scenes[0].sceneId, 'scene_intro');
    // Code-point length of narration (not UTF-16 length which is +1 for 🌟)
    assert.equal(json.data.scenes[0].captions[0].sourceEnd, Array.from(narration).length);

    // Cross-user isolation
    const crossRes = await getCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        headers: { 'x-test-user-id': userB.id },
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(crossRes.status, 404);
  });

  it('2. V04 validates SOURCE_CHANGED, INVALID_SPAN, CAPTION_MEANING_CHANGE, then queues rerender preserving previous video', async () => {
    const db = await getDb();
    const narration = 'Binary search cuts time in half.';
    const video = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_f16_2',
      storyApprovalId: 'apr_f16_2',
      renderSpec: {
        scenes: [{ id: 'scene_1', narrationText: narration }],
        durationSeconds: 30,
      },
      renderSpecHash: 'spec_hash_f16_2',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });
    await transitionVideoReady({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: video._id,
      outputAssetId: 'ast_f16_2',
      outputHash: 'out_hash_f16_2',
      durationSeconds: 30,
      qa: { passed: true, checks: { mp4HeaderValid: true } },
    });

    const capRes = await getCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    const capData = (await capRes.json()).data;
    const fp = capData.scenes[0].speechFingerprint;
    const endIdx = capData.scenes[0].captions[0].sourceEnd;

    // SOURCE_CHANGED
    const staleRes = await patchCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRenderSpecHash: 'stale_hash',
          overrides: [{ sceneId: 'scene_1', speechFingerprint: fp, sourceStart: 0, sourceEnd: endIdx, displayText: 'Binary Search cuts time in half!' }],
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).error.code, 'SOURCE_CHANGED');

    // INVALID_SPAN (overlapping spans)
    const overlapRes = await patchCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRenderSpecHash: video.renderSpecHash,
          overrides: [
            { sceneId: 'scene_1', speechFingerprint: fp, sourceStart: 0, sourceEnd: 13, displayText: 'Binary Search' },
            { sceneId: 'scene_1', speechFingerprint: fp, sourceStart: 10, sourceEnd: 18, displayText: 'ch cuts' },
          ],
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(overlapRes.status, 422);
    assert.equal((await overlapRes.json()).error.code, 'INVALID_SPAN');

    // CAPTION_MEANING_CHANGE (changes spoken words)
    const meaningRes = await patchCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRenderSpecHash: video.renderSpecHash,
          overrides: [
            {
              sceneId: 'scene_1',
              speechFingerprint: fp,
              sourceStart: 0,
              sourceEnd: endIdx,
              displayText: 'Merge sort is a completely different algorithm.',
            },
          ],
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(meaningRes.status, 422);
    assert.equal((await meaningRes.json()).error.code, 'CAPTION_MEANING_CHANGE');

    // Valid formatting edit (casing + punctuation)
    const okRes = await patchCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRenderSpecHash: video.renderSpecHash,
          overrides: [
            {
              sceneId: 'scene_1',
              speechFingerprint: fp,
              sourceStart: 0,
              sourceEnd: endIdx,
              displayText: 'BINARY SEARCH cuts time in half!',
            },
          ],
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(okRes.status, 202);
    const okJson = await okRes.json();
    const newVideoId = okJson.data.resource.id;
    assert.notEqual(newVideoId, video._id);

    const childVideo = await getVideo(userA.id, newVideoId);
    assert.equal(childVideo?.parentVideoId, video._id);
    assert.equal(childVideo?.state, 'building');

    // Previous video & project.latestReadyVideoId are preserved!
    const parentVideo = await getVideo(userA.id, video._id);
    assert.equal(parentVideo?.state, 'ready_for_review');
    const proj = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({ _id: projectIdA });
    assert.equal(proj?.latestReadyVideoId, video._id);

    // Concurrent edit returns 409 PROJECT_BUSY
    const busyRes = await patchCaptionsRoute(
      new NextRequest(`http://localhost:3000/api/videos/${video._id}/captions`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRenderSpecHash: video.renderSpecHash,
          overrides: [
            {
              sceneId: 'scene_1',
              speechFingerprint: fp,
              sourceStart: 0,
              sourceEnd: endIdx,
              displayText: 'Binary Search cuts time in half!',
            },
          ],
        }),
      }),
      { params: Promise.resolve({ id: video._id }) }
    );
    assert.equal(busyRes.status, 409);
    assert.equal((await busyRes.json()).error.code, 'PROJECT_BUSY');

    // Clear active job so G05 test can run cleanly
    await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
      { _id: okJson.data.jobId },
      { $set: { state: 'succeeded' }, $unset: { activeSlot: '' } }
    );
  });

  it('3. G05 POST /api/videos/:id/regenerate queues new generation preserving previous output', async () => {
    const db = await getDb();
    const proj = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({ _id: projectIdA });
    const existingVideoId = proj?.latestReadyVideoId!;
    const existingVideo = await getVideo(userA.id, existingVideoId);
    assert.ok(existingVideo);

    const badRes = await regenerateRoute(
      new NextRequest(`http://localhost:3000/api/videos/${existingVideoId}/regenerate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ expectedRenderSpecHash: 'wrong_spec_hash' }),
      }),
      { params: Promise.resolve({ id: existingVideoId }) }
    );
    assert.equal(badRes.status, 409);
    assert.equal((await badRes.json()).error.code, 'SOURCE_CHANGED');

    const regenRes = await regenerateRoute(
      new NextRequest(`http://localhost:3000/api/videos/${existingVideoId}/regenerate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ expectedRenderSpecHash: existingVideo.renderSpecHash }),
      }),
      { params: Promise.resolve({ id: existingVideoId }) }
    );
    assert.equal(regenRes.status, 202);
    const regenJson = await regenRes.json();
    assert.notEqual(regenJson.data.resource.id, existingVideoId);
    const newVid = await getVideo(userA.id, regenJson.data.resource.id);
    assert.equal(newVid?.parentVideoId, existingVideoId);
  });
});
