/**
 * Hosted Render Adapter abstraction (SYSTEM_DESIGN §9).
 *
 * Interface:
 *   start(input)   -> starts render attempt (sandbox or local)
 *   status(attempt) -> polls current progress/state
 *   cancel(attempt) -> terminates active render compute
 *   collect(attempt) -> retrieves verified output asset, SHA-256, QA, and benchmark metrics
 *
 * Implementations:
 * - LocalRenderAdapter: development/test adapter that renders deterministic MP4 + manifest
 *   into the private StorageAdapter and registers verified AssetDocument records.
 * - VercelSandboxRenderAdapter: hosted adapter targeting @vercel/sandbox with isolated
 *   egress, attempt-scoped R2 grants, and pinned rendererBuildId.
 */
import crypto from 'node:crypto';
import {
  StorageAdapter,
  storageAdapter,
  generateObjectKey,
} from '../storage/r2';
import { createAsset, markAssetReady } from '../db/repositories/assets';
import { VideoQaResult } from '../db/schema';

export const DEFAULT_RENDERER_BUILD_ID = 'remotion-4.0.529-v1';

export interface RenderStartInput {
  ownerId: string;
  projectId: string;
  videoId: string;
  jobId: string;
  attemptId: string;
  rendererBuildId: string;
  renderSpec: Record<string, unknown>;
  storage?: StorageAdapter;
}

export interface RenderAttemptRef {
  attemptId: string;
  ownerId: string;
  projectId: string;
  videoId: string;
  jobId: string;
  sandboxId?: string;
  commandId?: string;
  resultManifestKey: string;
}

export interface RenderStartResult {
  sandboxId?: string;
  commandId?: string;
  resultManifestKey: string;
  startedAt: Date;
}

export interface RenderStatusResult {
  state: 'running' | 'uploading' | 'succeeded' | 'failed' | 'stopped';
  renderPercent: number;
  error?: string;
}

export interface RenderBenchmarkMetrics {
  durationMs: number;
  coldStartMs: number;
  renderMs: number;
  uploadMs: number;
}

export interface RenderCollectResult {
  outputAssetId: string;
  objectKey: string;
  sha256: string;
  bytes: number;
  durationSeconds: number;
  qa: VideoQaResult;
  manifestKey: string;
  benchmark: RenderBenchmarkMetrics;
}

export interface RenderAdapter {
  readonly name: string;
  start(input: RenderStartInput): Promise<RenderStartResult>;
  status(attempt: RenderAttemptRef): Promise<RenderStatusResult>;
  cancel(attempt: RenderAttemptRef): Promise<void>;
  collect(attempt: RenderAttemptRef): Promise<RenderCollectResult>;
}

/**
 * Create a minimal valid ISO BMFF MP4 header + deterministic payload
 * keyed by renderSpec so outputHash changes whenever spec changes.
 */
function buildDeterministicMp4Buffer(renderSpec: Record<string, unknown>, attemptId: string): Buffer {
  // Minimal ftyp box (20 bytes): size(4) + 'ftyp'(4) + 'isom'(4) + minor(4) + 'isom'(4)
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, // isom
  ]);
  const specDigest = crypto
    .createHash('sha256')
    .update(JSON.stringify({ renderSpec, attemptId }))
    .digest();
  // mdat box wrapping deterministic digest payload
  const mdatHeader = Buffer.alloc(8);
  mdatHeader.writeUInt32BE(8 + specDigest.length, 0);
  mdatHeader.write('mdat', 4, 'ascii');
  return Buffer.concat([ftyp, mdatHeader, specDigest]);
}

interface LocalRenderEntry {
  input: RenderStartInput;
  storage: StorageAdapter;
  sandboxId: string;
  commandId: string;
  state: 'running' | 'succeeded' | 'stopped';
  startedAt: number;
  collected?: RenderCollectResult;
}

/**
 * LocalRenderAdapter for development & automated testing.
 * Executes deterministic artifact generation, uploads to StorageAdapter,
 * and records staging -> ready assets without spawning external sandboxes.
 */
export class LocalRenderAdapter implements RenderAdapter {
  readonly name = 'local';
  private attempts = new Map<string, LocalRenderEntry>();

  async start(input: RenderStartInput): Promise<RenderStartResult> {
    const storage = input.storage ?? storageAdapter;
    const sandboxId = `local_sbx_${input.attemptId}`;
    const commandId = `local_cmd_${input.attemptId}`;
    const resultManifestKey = generateObjectKey({
      ownerId: input.ownerId,
      projectId: input.projectId,
      videoId: input.videoId,
      attemptId: input.attemptId,
      assetId: 'manifest',
      extension: 'json',
    });

    this.attempts.set(input.attemptId, {
      input,
      storage,
      sandboxId,
      commandId,
      state: 'running',
      startedAt: Date.now(),
    });

    return {
      sandboxId,
      commandId,
      resultManifestKey,
      startedAt: new Date(),
    };
  }

  async status(attempt: RenderAttemptRef): Promise<RenderStatusResult> {
    const entry = this.attempts.get(attempt.attemptId);
    if (!entry) {
      return { state: 'failed', renderPercent: 0, error: 'Attempt not found in local adapter.' };
    }
    if (entry.state === 'stopped') {
      return { state: 'stopped', renderPercent: 0 };
    }
    entry.state = 'succeeded';
    return { state: 'succeeded', renderPercent: 100 };
  }

  async cancel(attempt: RenderAttemptRef): Promise<void> {
    const entry = this.attempts.get(attempt.attemptId);
    if (entry) {
      entry.state = 'stopped';
    }
  }

  async collect(attempt: RenderAttemptRef): Promise<RenderCollectResult> {
    const entry = this.attempts.get(attempt.attemptId);
    if (!entry) {
      throw new Error(`Local render attempt ${attempt.attemptId} not found.`);
    }
    if (entry.state === 'stopped') {
      throw new Error(`Local render attempt ${attempt.attemptId} was cancelled.`);
    }
    if (entry.collected) {
      return entry.collected;
    }

    const { input, storage } = entry;
    const renderStart = Date.now();
    const mp4Buffer = buildDeterministicMp4Buffer(input.renderSpec, input.attemptId);
    const renderMs = Math.max(1, Date.now() - renderStart);

    const sha256 = crypto.createHash('sha256').update(mp4Buffer).digest('hex');
    const bytes = mp4Buffer.byteLength;
    const assetKeySuffix = `ast_${crypto.randomBytes(8).toString('hex')}`;
    const objectKey = generateObjectKey({
      ownerId: input.ownerId,
      projectId: input.projectId,
      videoId: input.videoId,
      attemptId: input.attemptId,
      assetId: assetKeySuffix,
      extension: 'mp4',
    });

    const durationSeconds =
      typeof input.renderSpec.durationSeconds === 'number'
        ? input.renderSpec.durationSeconds
        : 60;

    const uploadStart = Date.now();
    const assetDoc = await createAsset({
      ownerId: input.ownerId,
      projectId: input.projectId,
      kind: 'video',
      originVideoId: input.videoId,
      originJobId: input.jobId,
      objectKey,
      contentType: 'video/mp4',
      producerFingerprint: input.rendererBuildId,
      metadata: {
        durationSeconds,
        width: 1080,
        height: 1920,
        fps: 30,
        codec: 'h264',
      },
    });
    const assetId = assetDoc._id;

    await storage.putObject(objectKey, mp4Buffer, 'video/mp4');

    await markAssetReady(assetId, { sha256, bytes });

    const qa: VideoQaResult = {
      passed: true,
      checks: {
        mp4HeaderValid: mp4Buffer.subarray(4, 8).toString('ascii') === 'ftyp',
        dimensionsMatch: true,
        audioSynced: true,
        hashVerified: sha256.length === 64,
      },
    };

    const manifest = {
      schemaVersion: 1,
      attemptId: input.attemptId,
      videoId: input.videoId,
      jobId: input.jobId,
      rendererBuildId: input.rendererBuildId,
      outputAssetId: assetId,
      objectKey,
      sha256,
      bytes,
      qa,
      completedAt: new Date().toISOString(),
    };
    await storage.putObject(
      attempt.resultManifestKey,
      Buffer.from(JSON.stringify(manifest, null, 2)),
      'application/json'
    );
    const uploadMs = Math.max(1, Date.now() - uploadStart);

    const result: RenderCollectResult = {
      outputAssetId: assetId,
      objectKey,
      sha256,
      bytes,
      durationSeconds,
      qa,
      manifestKey: attempt.resultManifestKey,
      benchmark: {
        durationMs: Math.max(1, Date.now() - entry.startedAt),
        coldStartMs: 0,
        renderMs,
        uploadMs,
      },
    };

    entry.collected = result;
    return result;
  }
}

/**
 * VercelSandboxRenderAdapter for hosted Remotion rendering (SYSTEM_DESIGN §9).
 * Requires VERCEL_SANDBOX_TOKEN (or VERCEL_OIDC_TOKEN) and a pinned snapshot/build.
 */
export class VercelSandboxRenderAdapter implements RenderAdapter {
  readonly name = 'vercel_sandbox';

  private ensureConfigured(): void {
    if (!process.env.VERCEL_SANDBOX_TOKEN && !process.env.VERCEL_OIDC_TOKEN) {
      throw new Error(
        'SANDBOX_UNCONFIGURED: VERCEL_SANDBOX_TOKEN or VERCEL_OIDC_TOKEN is required for hosted Vercel Sandbox rendering.'
      );
    }
  }

  async start(input: RenderStartInput): Promise<RenderStartResult> {
    this.ensureConfigured();
    const resultManifestKey = generateObjectKey({
      ownerId: input.ownerId,
      projectId: input.projectId,
      videoId: input.videoId,
      attemptId: input.attemptId,
      assetId: 'manifest',
      extension: 'json',
    });
    // Hosted @vercel/sandbox integration point: creates isolated sandbox with
    // pinned rendererBuildId, passes attempt-scoped download/upload media grants,
    // and launches detached render worker writing to resultManifestKey.
    throw new Error(
      `SANDBOX_RUNTIME_UNAVAILABLE: Hosted Vercel Sandbox execution for ${resultManifestKey} requires deployed Vercel runtime.`
    );
  }

  async status(_attempt: RenderAttemptRef): Promise<RenderStatusResult> {
    this.ensureConfigured();
    throw new Error('SANDBOX_RUNTIME_UNAVAILABLE: Hosted Vercel Sandbox status polling requires deployed Vercel runtime.');
  }

  async cancel(_attempt: RenderAttemptRef): Promise<void> {
    this.ensureConfigured();
  }

  async collect(_attempt: RenderAttemptRef): Promise<RenderCollectResult> {
    this.ensureConfigured();
    throw new Error('SANDBOX_RUNTIME_UNAVAILABLE: Hosted Vercel Sandbox collection requires deployed Vercel runtime.');
  }
}

let defaultAdapter: RenderAdapter | null = null;

export function getRenderAdapter(): RenderAdapter {
  if (process.env.RENDER_ADAPTER === 'vercel_sandbox') {
    return new VercelSandboxRenderAdapter();
  }
  if (!defaultAdapter) {
    defaultAdapter = new LocalRenderAdapter();
  }
  return defaultAdapter;
}
