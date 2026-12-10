/**
 * Render slot manager (resourceSlots collection).
 *
 * SYSTEM_DESIGN §8.4:
 * - Active render sandboxes: 2 globally (`render_global` slots 1 & 2), 1 per owner.
 * - Enforced by a leased DB render-slot claim so sleeping Inngest polling
 *   steps cannot exceed global compute capacity.
 * - A render slot remains reserved until its remote process is confirmed stopped
 *   or its hard lifetime expires; terminal cleanup frees conditionally on attemptId.
 */
import crypto from 'node:crypto';
import { getDb } from '../db/client';
import { COLLECTIONS, ResourceSlotDocument } from '../db/schema';

export const MAX_GLOBAL_RENDER_SLOTS = 2;
const DEFAULT_LEASE_MS = 90_000;

export type ReserveSlotResult =
  | { acquired: true; slotId: string; slotNumber: number; fence: number }
  | { acquired: false; reason: 'OWNER_SLOT_BUSY' | 'GLOBAL_SLOTS_FULL' };

/**
 * Idempotently ensure the 2 global render slots exist in MongoDB.
 */
export async function ensureGlobalRenderSlots(): Promise<void> {
  const db = await getDb();
  const col = db.collection<ResourceSlotDocument>(COLLECTIONS.RESOURCE_SLOTS);
  const now = new Date();

  for (let slotNumber = 1; slotNumber <= MAX_GLOBAL_RENDER_SLOTS; slotNumber++) {
    await col.updateOne(
      { resource: 'render_global', slotNumber },
      {
        $setOnInsert: {
          _id: `slot_render_global_${slotNumber}`,
          schemaVersion: 1,
          resource: 'render_global',
          slotNumber,
          state: 'free',
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  }
}

/**
 * Atomically reserve a global render slot for `(ownerId, attemptId)`.
 * Enforces:
 * 1. At most 1 active/reserved render_global slot per owner.
 * 2. At most MAX_GLOBAL_RENDER_SLOTS (2) globally.
 */
export async function reserveRenderSlot(params: {
  ownerId: string;
  attemptId: string;
  deadlineAt: Date;
}): Promise<ReserveSlotResult> {
  const { ownerId, attemptId, deadlineAt } = params;
  await ensureGlobalRenderSlots();

  const db = await getDb();
  const col = db.collection<ResourceSlotDocument>(COLLECTIONS.RESOURCE_SLOTS);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + DEFAULT_LEASE_MS);
  const leaseHolder = `render_${attemptId}`;

  // Check if owner already holds a render slot
  const existingOwnerSlot = await col.findOne({
    resource: 'render_global',
    ownerId,
    state: { $in: ['reserved', 'active', 'reclaiming'] },
  });
  if (existingOwnerSlot) {
    return { acquired: false, reason: 'OWNER_SLOT_BUSY' };
  }

  // Atomically claim a free slot
  const claimed = await col.findOneAndUpdate(
    {
      resource: 'render_global',
      state: 'free',
    },
    {
      $set: {
        state: 'reserved',
        ownerId,
        attemptId,
        deadlineAt,
        lease: { holder: leaseHolder, until: leaseUntil, fence: 1 },
        updatedAt: now,
      },
    },
    { returnDocument: 'after', sort: { slotNumber: 1 } }
  );

  if (!claimed) {
    return { acquired: false, reason: 'GLOBAL_SLOTS_FULL' };
  }

  return {
    acquired: true,
    slotId: claimed._id,
    slotNumber: claimed.slotNumber,
    fence: claimed.lease?.fence ?? 1,
  };
}

/**
 * Mark a reserved render slot as active once the sandbox/process starts.
 */
export async function activateRenderSlot(params: {
  slotId: string;
  attemptId: string;
  providerResourceId?: string;
}): Promise<boolean> {
  const { slotId, attemptId, providerResourceId } = params;
  const db = await getDb();
  const col = db.collection<ResourceSlotDocument>(COLLECTIONS.RESOURCE_SLOTS);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + DEFAULT_LEASE_MS);

  const res = await col.updateOne(
    { _id: slotId, attemptId, state: { $in: ['reserved', 'active'] } },
    {
      $set: {
        state: 'active',
        ...(providerResourceId ? { providerResourceId } : {}),
        'lease.until': leaseUntil,
        updatedAt: now,
      },
    }
  );
  return res.modifiedCount === 1;
}

/**
 * Conditionally release a render slot only if it still belongs to `attemptId`.
 * Prevents a stale worker from freeing another attempt's slot.
 */
export async function releaseRenderSlot(slotId: string, attemptId: string): Promise<boolean> {
  const db = await getDb();
  const col = db.collection<ResourceSlotDocument>(COLLECTIONS.RESOURCE_SLOTS);
  const now = new Date();

  const res = await col.updateOne(
    { _id: slotId, attemptId },
    {
      $set: { state: 'free', updatedAt: now },
      $unset: {
        ownerId: '',
        attemptId: '',
        lease: '',
        deadlineAt: '',
        providerResourceId: '',
      },
    }
  );
  return res.modifiedCount === 1;
}

/**
 * Reclaim any render slots whose hard deadlineAt has passed.
 * Used by periodic sweepers to prevent permanent slot starvation after crashes.
 */
export async function reclaimExpiredRenderSlots(now = new Date()): Promise<number> {
  const db = await getDb();
  const col = db.collection<ResourceSlotDocument>(COLLECTIONS.RESOURCE_SLOTS);

  const res = await col.updateMany(
    {
      resource: 'render_global',
      state: { $in: ['reserved', 'active', 'reclaiming'] },
      deadlineAt: { $lte: now },
    },
    {
      $set: { state: 'free', updatedAt: now },
      $unset: {
        ownerId: '',
        attemptId: '',
        lease: '',
        deadlineAt: '',
        providerResourceId: '',
      },
    }
  );
  return res.modifiedCount;
}

export function newAttemptId(): string {
  return `att_${crypto.randomBytes(12).toString('hex')}`;
}
