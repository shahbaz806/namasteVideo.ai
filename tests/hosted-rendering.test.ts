/**
 * F14 — Hosted rendering integration tests.
 *
 * Covers:
 * 1. Global render slot manager: max 2 global slots, max 1 per owner, conditional release, deadline reclaim
 * 2. LocalRenderAdapter: start -> status -> collect (staging -> ready asset, MP4 header, SHA-256, manifest, QA, benchmark)
 * 3. LocalRenderAdapter: cancel stops attempt and blocks collect
 * 4. VercelSandboxRenderAdapter: fails closed with SANDBOX_UNCONFIGURED when credentials are missing
 * 5. VideoDocument version retention: previous ready video preserved when new video builds or fails
 * 6. G01 POST /api/projects/:id/generations: validation, CAS revision/hash checks, approval + video + job + outbox creation, PROJECT_BUSY
 * 7. V01 GET /api/projects/:id/videos & V02 GET /api/videos/:id: listing, lookup, and ownership isolation
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { provisionUser } from '../apps/web/lib/auth/admission';
import { getDb, closeMongoClient } from '../apps/web/lib/db/client';
import { COLLECTIONS, DraftDocument, JobDocument, ProjectDocument } from '../apps/web/lib/db/schema';
import { POST as createProjectRoute } from '../apps/web/app/api/projects/route';
import { PATCH as patchDraftRoute } from '../apps/web/app/api/projects/[id]/draft/route';
import { POST as createGenerationRoute } from '../apps/web/app/api/projects/[id]/generations/route';
import { GET as listVideosRoute } from '../apps/web/app/api/projects/[id]/videos/route';
import { GET as getVideoRoute } from '../apps/web/app/api/videos/[id]/route';
import {
  ensureGlobalRenderSlots,
  reserveRenderSlot,
  activateRenderSlot,
  releaseRenderSlot,
  reclaimExpiredRenderSlots,
  newAttemptId,
} from '../apps/web/lib/render/slots';
import {
  LocalRenderAdapter,
  VercelSandboxRenderAdapter,
  DEFAULT_RENDERER_BUILD_ID,
} from '../apps/web/lib/render/adapter';
import { MemoryStorageAdapter } from '../apps/web/lib/storage/r2';
import { getAssetById } from '../apps/web/lib/db/repositories/assets';
import {
  createVideoRecord,
  transitionVideoReady,
  markVideoFailed,
  listProjectVideos,
  getVideo,
} from '../apps/web/lib/db/repositories/videos';

let userA: { id: string; email: string };
let userB: { id: string; email: string };
let userC: { id: string; email: string };
let projectIdA: string;
let projectIdB: string;

function randomIdempKey() {
  return `idemp_${crypto.randomUUID()}`;
}

describe('F14: Hosted Rendering Integration', () => {
  before(async () => {
    await getDb();
    const ts = Date.now();

    const provA = await provisionUser({
      email: `f14-user-a-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F14 User A',
      operatorRef: 'test-runner',
    });
    userA = { id: provA.userId, email: provA.email };

    const provB = await provisionUser({
      email: `f14-user-b-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F14 User B',
      operatorRef: 'test-runner',
    });
    userB = { id: provB.userId, email: provB.email };

    const provC = await provisionUser({
      email: `f14-user-c-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F14 User C',
      operatorRef: 'test-runner',
    });
    userC = { id: provC.userId, email: provC.email };

    const resA = await createProjectRoute(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ title: 'F14 Project A' }),
      })
    );
    assert.equal(resA.status, 201);
    projectIdA = (await resA.json()).data.id;

    const resB = await createProjectRoute(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userB.id,
        },
        body: JSON.stringify({ title: 'F14 Project B' }),
      })
    );
    assert.equal(resB.status, 201);
    projectIdB = (await resB.json()).data.id;
  });

  after(async () => {
    const db = await getDb();
    // Clean up any test slots
    await db.collection(COLLECTIONS.RESOURCE_SLOTS).updateMany(
      { resource: 'render_global' },
      {
        $set: { state: 'free', updatedAt: new Date() },
        $unset: { ownerId: '', attemptId: '', lease: '', deadlineAt: '', providerResourceId: '' },
      }
    );
    await closeMongoClient();
  });

  it('1. Render slot manager: enforces 2 global slots, 1 per owner, conditional release & reclaim', async () => {
    const db = await getDb();
    await ensureGlobalRenderSlots();
    // Reset slots before test
    await db.collection(COLLECTIONS.RESOURCE_SLOTS).updateMany(
      { resource: 'render_global' },
      {
        $set: { state: 'free', updatedAt: new Date() },
        $unset: { ownerId: '', attemptId: '', lease: '', deadlineAt: '', providerResourceId: '' },
      }
    );

    const att1 = newAttemptId();
    const att2 = newAttemptId();
    const att3 = newAttemptId();
    const deadline = new Date(Date.now() + 60_000);

    // User A acquires slot 1
    const r1 = await reserveRenderSlot({ ownerId: userA.id, attemptId: att1, deadlineAt: deadline });
    assert.equal(r1.acquired, true);

    // User A cannot acquire a second concurrent slot
    const rA2 = await reserveRenderSlot({ ownerId: userA.id, attemptId: newAttemptId(), deadlineAt: deadline });
    assert.equal(rA2.acquired, false);
    if (!rA2.acquired) assert.equal(rA2.reason, 'OWNER_SLOT_BUSY');

    // User B acquires slot 2
    const r2 = await reserveRenderSlot({ ownerId: userB.id, attemptId: att2, deadlineAt: deadline });
    assert.equal(r2.acquired, true);

    // User C is blocked because all 2 global slots are full
    const r3 = await reserveRenderSlot({ ownerId: userC.id, attemptId: att3, deadlineAt: deadline });
    assert.equal(r3.acquired, false);
    if (!r3.acquired) assert.equal(r3.reason, 'GLOBAL_SLOTS_FULL');

    if (r1.acquired) {
      const activated = await activateRenderSlot({
        slotId: r1.slotId,
        attemptId: att1,
        providerResourceId: 'sbx_123',
      });
      assert.equal(activated, true);

      // Wrong attemptId cannot release slot 1
      const wrongRelease = await releaseRenderSlot(r1.slotId, 'att_wrong');
      assert.equal(wrongRelease, false);

      // Correct attemptId releases slot 1
      const okRelease = await releaseRenderSlot(r1.slotId, att1);
      assert.equal(okRelease, true);
    }

    // Reclaim expired slots (test deadline sweeper)
    const reclaimed = await reclaimExpiredRenderSlots(new Date(Date.now() + 120_000));
    assert.ok(reclaimed >= 1);
  });

  it('2. LocalRenderAdapter: start -> status -> collect registers ready asset, manifest, QA & benchmark', async () => {
    const adapter = new LocalRenderAdapter();
    const storage = new MemoryStorageAdapter();
    const attemptId = newAttemptId();
    const videoId = `vid_${crypto.randomBytes(8).toString('hex')}`;
    const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;

    const startRes = await adapter.start({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId,
      jobId,
      attemptId,
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
      renderSpec: { storyboardId: 'stb_1', durationSeconds: 45 },
      storage,
    });
    assert.ok(startRes.sandboxId?.startsWith('local_sbx_'));
    assert.ok(startRes.resultManifestKey.endsWith('manifest.json'));

    const statusRes = await adapter.status({
      attemptId,
      ownerId: userA.id,
      projectId: projectIdA,
      videoId,
      jobId,
      sandboxId: startRes.sandboxId,
      commandId: startRes.commandId,
      resultManifestKey: startRes.resultManifestKey,
    });
    assert.equal(statusRes.state, 'succeeded');
    assert.equal(statusRes.renderPercent, 100);

    const collected = await adapter.collect({
      attemptId,
      ownerId: userA.id,
      projectId: projectIdA,
      videoId,
      jobId,
      sandboxId: startRes.sandboxId,
      commandId: startRes.commandId,
      resultManifestKey: startRes.resultManifestKey,
    });
    assert.equal(collected.qa.passed, true);
    assert.equal(collected.qa.checks.mp4HeaderValid, true);
    assert.equal(collected.qa.checks.hashVerified, true);
    assert.equal(collected.durationSeconds, 45);
    assert.ok(collected.bytes > 20);
    assert.ok(collected.benchmark.durationMs >= 1);

    const asset = await getAssetById(collected.outputAssetId);
    assert.ok(asset);
    assert.equal(asset.state, 'ready');
    assert.equal(asset.sha256, collected.sha256);

    const storedMp4 = await storage.getObject(collected.objectKey);
    assert.ok(storedMp4);
    assert.equal(storedMp4.data.subarray(4, 8).toString('ascii'), 'ftyp');

    const storedManifest = await storage.getObject(collected.manifestKey);
    assert.ok(storedManifest);
    const parsedManifest = JSON.parse(storedManifest.data.toString('utf8'));
    assert.equal(parsedManifest.outputAssetId, collected.outputAssetId);
  });

  it('3. LocalRenderAdapter: cancel stops attempt and prevents collect', async () => {
    const adapter = new LocalRenderAdapter();
    const attemptId = newAttemptId();
    const startRes = await adapter.start({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: 'vid_cancel_1',
      jobId: 'job_cancel_1',
      attemptId,
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
      renderSpec: {},
    });

    const ref = {
      attemptId,
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: 'vid_cancel_1',
      jobId: 'job_cancel_1',
      sandboxId: startRes.sandboxId,
      commandId: startRes.commandId,
      resultManifestKey: startRes.resultManifestKey,
    };
    await adapter.cancel(ref);
    const status = await adapter.status(ref);
    assert.equal(status.state, 'stopped');

    await assert.rejects(() => adapter.collect(ref), /cancelled/);
  });

  it('4. VercelSandboxRenderAdapter: fails closed when credentials are unconfigured', async () => {
    const prevSandbox = process.env.VERCEL_SANDBOX_TOKEN;
    const prevOidc = process.env.VERCEL_OIDC_TOKEN;
    delete process.env.VERCEL_SANDBOX_TOKEN;
    delete process.env.VERCEL_OIDC_TOKEN;

    try {
      const adapter = new VercelSandboxRenderAdapter();
      await assert.rejects(
        () =>
          adapter.start({
            ownerId: userA.id,
            projectId: projectIdA,
            videoId: 'vid_sbx_1',
            jobId: 'job_sbx_1',
            attemptId: newAttemptId(),
            rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
            renderSpec: {},
          }),
        /SANDBOX_UNCONFIGURED/
      );
    } finally {
      if (prevSandbox !== undefined) process.env.VERCEL_SANDBOX_TOKEN = prevSandbox;
      if (prevOidc !== undefined) process.env.VERCEL_OIDC_TOKEN = prevOidc;
    }
  });

  it('5. Video version retention: preserves previous ready video when a newer video fails', async () => {
    const db = await getDb();
    const v1 = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_v1',
      storyApprovalId: 'apr_v1',
      renderSpec: { v: 1 },
      renderSpecHash: 'hash_v1',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });

    const ok = await transitionVideoReady({
      ownerId: userA.id,
      projectId: projectIdA,
      videoId: v1._id,
      outputAssetId: 'ast_v1',
      outputHash: 'out_hash_v1',
      durationSeconds: 60,
      qa: { passed: true, checks: { mp4HeaderValid: true } },
    });
    assert.equal(ok, true);

    // Start v2, then fail it
    const v2 = await createVideoRecord({
      ownerId: userA.id,
      projectId: projectIdA,
      storyboardId: 'stb_v2',
      storyApprovalId: 'apr_v2',
      parentVideoId: v1._id,
      renderSpec: { v: 2 },
      renderSpecHash: 'hash_v2',
      resolvedVoice: { preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true },
      rendererBuildId: DEFAULT_RENDERER_BUILD_ID,
    });
    await markVideoFailed(userA.id, v2._id);

    const proj = await db.collection<ProjectDocument>(COLLECTIONS.PROJECTS).findOne({ _id: projectIdA });
    assert.equal(proj?.latestReadyVideoId, v1._id, 'latestReadyVideoId must remain v1 after v2 fails');

    const v1Check = await getVideo(userA.id, v1._id);
    assert.equal(v1Check?.state, 'ready_for_review');
    const v2Check = await getVideo(userA.id, v2._id);
    assert.equal(v2Check?.state, 'failed');
  });

  it('6. G01 POST /api/projects/:id/generations & V01/V02 video endpoints with ownership isolation', async () => {
    const db = await getDb();

    // Update User A's draft so it has valid topic, audience, voicePreset, and no validation issues
    const draftBefore = await db
      .collection<DraftDocument>(COLLECTIONS.DRAFTS)
      .findOne({ projectId: projectIdA, ownerId: userA.id });
    assert.ok(draftBefore);

    const patchRes = await patchDraftRoute(
      new NextRequest(`http://localhost:3000/api/projects/${projectIdA}/draft`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedRevision: draftBefore.revision,
          changes: {
            topic: 'How Binary Search Cuts Search Time in Half',
            audience: 'CS students preparing for interviews',
            voicePreset: 'daniel-test',
          },
        }),
      }),
      { params: Promise.resolve({ id: projectIdA }) }
    );
    assert.equal(patchRes.status, 200);
    const updatedDraft = (await patchRes.json()).data;

    // Clear planStale / validationIssues if present so G01 accepts clean draft
    await db.collection<DraftDocument>(COLLECTIONS.DRAFTS).updateOne(
      { projectId: projectIdA, ownerId: userA.id },
      { $set: { planStale: false, validationIssues: [] } }
    );

    // Reject wrong contentHash
    const badHashRes = await createGenerationRoute(
      new NextRequest(`http://localhost:3000/api/projects/${projectIdA}/generations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedDraftRevision: updatedDraft.revision,
          expectedContentHash: 'wrong_hash',
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: projectIdA }) }
    );
    assert.equal(badHashRes.status, 409);
    assert.equal((await badHashRes.json()).error.code, 'HASH_MISMATCH');

    // Valid G01 generation request
    const idempKey = randomIdempKey();
    const genRes = await createGenerationRoute(
      new NextRequest(`http://localhost:3000/api/projects/${projectIdA}/generations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': idempKey,
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedDraftRevision: updatedDraft.revision,
          expectedContentHash: updatedDraft.contentHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: projectIdA }) }
    );
    assert.equal(genRes.status, 202);
    const genJson = await genRes.json();
    assert.equal(genJson.data.state, 'queued');
    assert.equal(genJson.data.resource.kind, 'video');
    const createdVideoId = genJson.data.resource.id;
    const createdJobId = genJson.data.jobId;

    // Verify job has activeSlot: true
    const jobDoc = await db.collection<JobDocument>(COLLECTIONS.JOBS).findOne({ _id: createdJobId });
    assert.equal(jobDoc?.activeSlot, true);

    // Second concurrent generation request fails with 409 PROJECT_BUSY
    const busyRes = await createGenerationRoute(
      new NextRequest(`http://localhost:3000/api/projects/${projectIdA}/generations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({
          expectedDraftRevision: updatedDraft.revision,
          expectedContentHash: updatedDraft.contentHash,
          approve: true,
        }),
      }),
      { params: Promise.resolve({ id: projectIdA }) }
    );
    assert.equal(busyRes.status, 409);
    assert.equal((await busyRes.json()).error.code, 'PROJECT_BUSY');

    // V01 list videos for User A
    const listRes = await listVideosRoute(
      new NextRequest(`http://localhost:3000/api/projects/${projectIdA}/videos`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: projectIdA }) }
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.data.some((v: { id: string }) => v.id === createdVideoId));

    // V02 get video for User A
    const getRes = await getVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${createdVideoId}`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: createdVideoId }) }
    );
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).data.id, createdVideoId);

    // Ownership isolation: User B gets 404 on User A's video
    const crossUserRes = await getVideoRoute(
      new NextRequest(`http://localhost:3000/api/videos/${createdVideoId}`, {
        headers: { 'x-test-user-id': userB.id },
      }),
      { params: Promise.resolve({ id: createdVideoId }) }
    );
    assert.equal(crossUserRes.status, 404);
  });
});
