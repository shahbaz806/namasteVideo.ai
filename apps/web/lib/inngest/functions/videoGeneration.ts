/**
 * Inngest function: video/generation workflow.
 *
 * This function is the durable execution coordinator for a generation job.
 * Business state lives in MongoDB (jobs, jobStages, stageAttempts collections).
 * Inngest handles: at-least-once delivery, bounded retries, durable waits.
 *
 * Stage keys (deterministic per DB_DESIGN §5.4):
 *   plan → speech:<sceneId> (N) → compile → render → validate → finalize
 *
 * This first version implements the full state-machine skeleton. Actual
 * provider calls (ElevenLabs, Remotion) are deferred to F14; this function
 * manages slot acquisition, stage records, progress updates, and completion.
 */
import { inngest } from '../client';
import { getDb } from '../../db/client';
import {
  COLLECTIONS,
  JobDocument,
  JobStageDocument,
  RenderAttemptDocument,
  VideoDocument,
} from '../../db/schema';
import { getRenderAdapter, DEFAULT_RENDERER_BUILD_ID, RenderCollectResult } from '../../render/adapter';
import {
  reserveRenderSlot,
  activateRenderSlot,
  releaseRenderSlot,
  newAttemptId,
} from '../../render/slots';
import { transitionVideoReady, markVideoFailed } from '../../db/repositories/videos';

/** Stage states from DB_DESIGN. */
type StageState = 'pending' | 'leased' | 'request_started' | 'outcome_unknown' | 'succeeded' | 'failed' | 'cancelled';

/** Deterministic stage keys for a generation job. */
function generationStageKeys(sceneIds: string[]): string[] {
  return [
    'plan',
    ...sceneIds.map((id) => `speech:${id}`),
    'compile',
    'render',
    'validate',
    'finalize',
  ];
}

export const videoGenerationFunction = inngest.createFunction(
  {
    id: 'video-generation',
    name: 'Video Generation Workflow',
    triggers: [{ event: 'video/generation.requested' }],
    retries: 3,
    // Concurrency: at most 1 step executing per job (not per project — the
    // project slot is enforced by MongoDB's active_project_job unique index).
    concurrency: {
      limit: 1,
      key: 'event.data.jobId',
    },
  },
  async ({ event, step }) => {
    const { jobId, projectId, ownerId } = event.data as {
      jobId: string;
      projectId: string;
      ownerId: string;
    };

    // ── Step 1: Transition job to running ────────────────────────────────────
    const jobRecord = await step.run('transition-to-running', async () => {
      const db = await getDb();
      const jobs = db.collection<JobDocument>(COLLECTIONS.JOBS);

      const job = await jobs.findOne({ _id: jobId, ownerId, projectId });
      if (!job) {
        throw new Error(`Job ${jobId} not found — cannot start generation.`);
      }

      // Guard: only transition from queued state
      if (job.state !== 'queued') {
        // Already running / terminal — treat as no-op for idempotency
        return { state: job.state, stage: job.stage, sceneIds: [] as string[], videoId: null as string | null };
      }

      const now = new Date();
      await jobs.updateOne(
        { _id: jobId, state: 'queued' },
        {
          $set: {
            state: 'running',
            stage: 'planning',
            updatedAt: now,
          },
        }
      );

      // Extract sceneIds & optional videoId from inputSnapshot
      const snapshot = (job.inputSnapshot ?? {}) as Record<string, unknown>;
      const sceneIds: string[] = Array.isArray(snapshot.sceneIds) ? (snapshot.sceneIds as string[]) : [];
      const videoId = typeof snapshot.videoId === 'string' ? snapshot.videoId : null;

      return { state: 'running' as const, stage: 'planning' as const, sceneIds, videoId };
    });

    // If the job was not in queued state, abort gracefully (idempotent)
    if (jobRecord.state !== 'running') {
      return { outcome: 'skipped', reason: `Job was in state: ${jobRecord.state}` };
    }

    const sceneIds = jobRecord.sceneIds;
    const videoId = jobRecord.videoId;
    const stageKeys = generationStageKeys(sceneIds);
    let renderCollectResult: RenderCollectResult | null = null;

    // ── Step 2: Create stage records ─────────────────────────────────────────
    await step.run('create-stage-records', async () => {
      const db = await getDb();
      const stages = db.collection<JobStageDocument>(COLLECTIONS.JOB_STAGES);
      const now = new Date();

      // Idempotent upsert — if stages exist (re-run), skip
      for (const stageKey of stageKeys) {
        await stages.updateOne(
          { jobId, stageKey },
          {
            $setOnInsert: {
              _id: `stage_${jobId}_${stageKey.replace(/:/g, '_')}`,
              schemaVersion: 1,
              jobId,
              projectId,
              ownerId,
              stageKey,
              state: 'pending' as StageState,
              fingerprint: '',
              fence: 0,
              artifactIds: [],
              createdAt: now,
              updatedAt: now,
            },
          },
          { upsert: true }
        );
      }
    });

    // ── Step 3: Execute stages (skeleton — real work deferred to F14) ────────
    // For each stage we: lease → do work → mark succeeded.
    // Speech stages are marked with per-scene progress updates.
    let completedScenes = 0;
    const totalScenes = sceneIds.length;

    for (const stageKey of stageKeys) {
      // Check for cancellation before starting each stage
      const isCancelled = await step.run(`check-cancel-${stageKey}`, async () => {
        const db = await getDb();
        const job = await db
          .collection<JobDocument>(COLLECTIONS.JOBS)
          .findOne({ _id: jobId });
        return job?.state === 'cancel_requested' || job?.state === 'cancelled';
      });

      if (isCancelled) {
        await step.run('cancel-cleanup', async () => {
          const db = await getDb();
          const now = new Date();
          await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
            { _id: jobId },
            {
              $set: {
                state: 'cancelled',
                activeSlot: undefined,
                finishedAt: now,
                updatedAt: now,
                actions: { cancel: false, retry: false, regenerate: true },
              },
              $unset: { activeSlot: '' },
            }
          );
          // Cancel all pending stages
          await db
            .collection<JobStageDocument>(COLLECTIONS.JOB_STAGES)
            .updateMany(
              { jobId, state: { $in: ['pending', 'leased'] } },
              { $set: { state: 'cancelled' as StageState, updatedAt: now } }
            );
          if (videoId) {
            await markVideoFailed(ownerId, videoId);
          }
        });
        return { outcome: 'cancelled' };
      }

      // Execute stage
      const stageOutput = await step.run(`stage-${stageKey}`, async () => {
        const db = await getDb();
        const stages = db.collection<JobStageDocument>(COLLECTIONS.JOB_STAGES);
        const jobs = db.collection<JobDocument>(COLLECTIONS.JOBS);
        const now = new Date();
        const stageId = `stage_${jobId}_${stageKey.replace(/:/g, '_')}`;

        // Lease the stage
        await stages.updateOne(
          { jobId, stageKey, state: 'pending' },
          {
            $set: {
              state: 'leased' as StageState,
              updatedAt: now,
            },
            $inc: { fence: 1 },
          }
        );

        let collected: RenderCollectResult | null = null;

        if (stageKey === 'render' && videoId) {
          await jobs.updateOne(
            { _id: jobId },
            { $set: { stage: 'render', 'progress.renderPercent': 0, updatedAt: now } }
          );

          const attemptId = newAttemptId();
          const deadlineAt = new Date(Date.now() + 15 * 60 * 1000); // 15m provisional render deadline
          const slotRes = await reserveRenderSlot({ ownerId, attemptId, deadlineAt });
          if (!slotRes.acquired) {
            throw new Error(`RENDER_SLOT_BUSY: ${slotRes.reason}`);
          }

          const adapter = getRenderAdapter();
          const videoDoc = await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).findOne({
            _id: videoId,
            ownerId,
          });
          const rendererBuildId = videoDoc?.rendererBuildId ?? DEFAULT_RENDERER_BUILD_ID;
          const renderSpec = videoDoc?.renderSpec ?? {};

          const attemptDoc: RenderAttemptDocument = {
            _id: attemptId,
            schemaVersion: 1,
            ownerId,
            projectId,
            jobId,
            videoId,
            stageId,
            fence: slotRes.fence,
            attemptNumber: 1,
            state: 'allocating',
            rendererBuildId,
            deadlineAt,
            resultManifestKey: '',
            slotId: slotRes.slotId,
            createdAt: now,
            updatedAt: now,
          };
          await db.collection<RenderAttemptDocument>(COLLECTIONS.RENDER_ATTEMPTS).insertOne(attemptDoc);

          try {
            const startRes = await adapter.start({
              ownerId,
              projectId,
              videoId,
              jobId,
              attemptId,
              rendererBuildId,
              renderSpec,
            });
            await activateRenderSlot({
              slotId: slotRes.slotId,
              attemptId,
              providerResourceId: startRes.sandboxId,
            });
            await db.collection<RenderAttemptDocument>(COLLECTIONS.RENDER_ATTEMPTS).updateOne(
              { _id: attemptId },
              {
                $set: {
                  state: 'running',
                  sandboxId: startRes.sandboxId,
                  commandId: startRes.commandId,
                  resultManifestKey: startRes.resultManifestKey,
                  lastObservedAt: new Date(),
                  updatedAt: new Date(),
                },
              }
            );

            const statusRes = await adapter.status({
              attemptId,
              ownerId,
              projectId,
              videoId,
              jobId,
              sandboxId: startRes.sandboxId,
              commandId: startRes.commandId,
              resultManifestKey: startRes.resultManifestKey,
            });

            if (statusRes.state === 'failed' || statusRes.state === 'stopped') {
              await db.collection<RenderAttemptDocument>(COLLECTIONS.RENDER_ATTEMPTS).updateOne(
                { _id: attemptId },
                { $set: { state: 'failed', updatedAt: new Date() } }
              );
              throw new Error(statusRes.error || 'Render attempt failed.');
            }

            collected = await adapter.collect({
              attemptId,
              ownerId,
              projectId,
              videoId,
              jobId,
              sandboxId: startRes.sandboxId,
              commandId: startRes.commandId,
              resultManifestKey: startRes.resultManifestKey,
            });

            await db.collection<RenderAttemptDocument>(COLLECTIONS.RENDER_ATTEMPTS).updateOne(
              { _id: attemptId },
              { $set: { state: 'succeeded', lastObservedAt: new Date(), updatedAt: new Date() } }
            );
            await jobs.updateOne(
              { _id: jobId },
              { $set: { 'progress.renderPercent': 100, updatedAt: new Date() } }
            );
          } finally {
            await releaseRenderSlot(slotRes.slotId, attemptId);
          }
        } else if (stageKey === 'validate' && videoId) {
          await jobs.updateOne(
            { _id: jobId },
            { $set: { stage: 'validate', updatedAt: now } }
          );
          await db.collection<VideoDocument>(COLLECTIONS.VIDEOS).updateOne(
            { _id: videoId, ownerId, state: 'building' },
            { $set: { state: 'validating', updatedAt: now } }
          );
          if (renderCollectResult && !renderCollectResult.qa.passed) {
            await markVideoFailed(ownerId, videoId);
            throw new Error('OUTPUT_INVALID: Rendered video failed QA checks.');
          }
        } else if (stageKey === 'finalize') {
          await jobs.updateOne(
            { _id: jobId },
            { $set: { stage: 'finalize', updatedAt: now } }
          );
          if (videoId && renderCollectResult) {
            await transitionVideoReady({
              ownerId,
              projectId,
              videoId,
              outputAssetId: renderCollectResult.outputAssetId,
              outputHash: renderCollectResult.sha256,
              durationSeconds: renderCollectResult.durationSeconds,
              qa: renderCollectResult.qa,
            });
          }
        } else if (stageKey.startsWith('speech:')) {
          completedScenes++;
          await jobs.updateOne(
            { _id: jobId },
            {
              $set: {
                stage: 'speech',
                'progress.completedScenes': completedScenes,
                'progress.totalScenes': totalScenes,
                updatedAt: now,
              },
            }
          );
        }

        // Mark stage succeeded
        await stages.updateOne(
          { jobId, stageKey },
          { $set: { state: 'succeeded' as StageState, updatedAt: new Date() } }
        );

        return collected;
      });

      if (stageOutput) {
        renderCollectResult = stageOutput;
      }
    }

    // ── Step 4: Mark job succeeded ────────────────────────────────────────────
    await step.run('mark-succeeded', async () => {
      const db = await getDb();
      const now = new Date();
      await db.collection<JobDocument>(COLLECTIONS.JOBS).updateOne(
        { _id: jobId, state: 'running' },
        {
          $set: {
            state: 'succeeded',
            stage: 'finalize',
            finishedAt: now,
            updatedAt: now,
            'progress.renderPercent': 100,
            ...(videoId ? { result: { kind: 'video', videoId } } : {}),
            actions: { cancel: false, retry: false, regenerate: true },
          },
          $unset: { activeSlot: '' },
        }
      );
    });

    return { outcome: 'succeeded', jobId };
  }
);
