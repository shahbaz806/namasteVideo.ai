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
import { COLLECTIONS, JobDocument, JobStageDocument } from '../../db/schema';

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
        return { state: job.state, stage: job.stage, sceneIds: [] as string[] };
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

      // Extract sceneIds from inputSnapshot (best-effort; fallback to empty)
      const sceneIds: string[] =
        (job.inputSnapshot as Record<string, unknown>)?.sceneIds as string[] ?? [];

      return { state: 'running' as const, stage: 'planning' as const, sceneIds };
    });

    // If the job was not in queued state, abort gracefully (idempotent)
    if (jobRecord.state !== 'running') {
      return { outcome: 'skipped', reason: `Job was in state: ${jobRecord.state}` };
    }

    const sceneIds = jobRecord.sceneIds;
    const stageKeys = generationStageKeys(sceneIds);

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
        });
        return { outcome: 'cancelled' };
      }

      // Execute stage (skeleton)
      await step.run(`stage-${stageKey}`, async () => {
        const db = await getDb();
        const stages = db.collection<JobStageDocument>(COLLECTIONS.JOB_STAGES);
        const jobs = db.collection<JobDocument>(COLLECTIONS.JOBS);
        const now = new Date();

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

        // --- Real provider work goes here (F14) ---
        // For now: immediately succeed (skeleton execution).

        // Mark stage succeeded
        await stages.updateOne(
          { jobId, stageKey },
          { $set: { state: 'succeeded' as StageState, updatedAt: now } }
        );

        // Update progress on speech stages
        if (stageKey.startsWith('speech:')) {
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
        } else if (stageKey === 'render') {
          await jobs.updateOne(
            { _id: jobId },
            {
              $set: {
                stage: 'render',
                'progress.renderPercent': 0,
                updatedAt: now,
              },
            }
          );
        } else if (stageKey === 'finalize') {
          await jobs.updateOne(
            { _id: jobId },
            { $set: { stage: 'finalize', updatedAt: now } }
          );
        }
      });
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
            actions: { cancel: false, retry: false, regenerate: true },
          },
          $unset: { activeSlot: '' },
        }
      );
    });

    return { outcome: 'succeeded', jobId };
  }
);
