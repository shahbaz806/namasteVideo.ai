/**
 * Outbox dispatcher.
 *
 * SYSTEM_DESIGN: "The outbox dispatcher is an application workflow reading
 * MongoDB. Inngest coordinates steps executed by application handlers; it
 * is not the render compute host."
 *
 * Pattern: on job creation we write an outbox record then immediately try
 * to dispatch it. The dispatch leases the record, sends the Inngest event,
 * and marks it sent. If the process crashes between write and dispatch,
 * the reconciliation scanner (future F14) re-dispatches pending records
 * past their availableAt timestamp.
 *
 * Outbox contains IDs only; content stays in protected records (DB_DESIGN §5.6).
 */
import crypto from 'node:crypto';
import { getDb } from '../db/client';
import { COLLECTIONS, OutboxDocument } from '../db/schema';
import { inngest } from '../inngest/client';

const LEASE_DURATION_MS = 30_000; // 30 s

export interface OutboxRecord {
  ownerId?: string;
  projectId?: string;
  aggregateId: string;
  eventType: string;
  payloadIds: Record<string, string>;
}

/**
 * Write an outbox event record (pending, available immediately).
 * Call this inside the same logical write that creates/mutates domain state,
 * before calling dispatchOutboxEvent — it ensures the record survives crashes.
 */
export async function writeOutboxEvent(record: OutboxRecord): Promise<string> {
  const db = await getDb();
  const outboxId = `outbox_${crypto.randomBytes(16).toString('hex')}`;
  const now = new Date();

  const doc: OutboxDocument = {
    _id: outboxId,
    schemaVersion: 1,
    ownerId: record.ownerId,
    projectId: record.projectId,
    eventId: crypto.randomBytes(16).toString('hex'),
    aggregateId: record.aggregateId,
    eventType: record.eventType,
    payloadIds: record.payloadIds,
    state: 'pending',
    attempts: 0,
    availableAt: now,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection<OutboxDocument>(COLLECTIONS.OUTBOX).insertOne(doc);
  return outboxId;
}

/**
 * Attempt to dispatch a single outbox event to Inngest.
 * - Acquires a lease to prevent duplicate dispatch under concurrent callers.
 * - On success marks the record `sent`.
 * - On failure increments attempts; leaves available for re-dispatch.
 * - If attempts ≥ 5 marks dead.
 */
export async function dispatchOutboxEvent(outboxId: string): Promise<void> {
  const db = await getDb();
  const col = db.collection<OutboxDocument>(COLLECTIONS.OUTBOX);

  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_DURATION_MS);
  const leaseHolder = `dispatch_${crypto.randomBytes(8).toString('hex')}`;

  // Atomically acquire lease — only transitions pending/available records
  const result = await col.findOneAndUpdate(
    {
      _id: outboxId,
      state: 'pending',
      availableAt: { $lte: now },
    },
    {
      $set: {
        state: 'leased',
        lease: { holder: leaseHolder, until: leaseUntil, fence: 1 },
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  if (!result) {
    // Already leased or sent — skip silently (idempotent)
    return;
  }

  const record = result;

  try {
    // Send event to Inngest (event name maps to our function triggers)
    await inngest.send({
      name: record.eventType as 'video/generation.requested',
      data: record.payloadIds as Record<string, string>,
    });

    await col.updateOne(
      { _id: outboxId, 'lease.holder': leaseHolder },
      {
        $set: {
          state: 'sent',
          sentAt: new Date(),
          updatedAt: new Date(),
        },
        $unset: { lease: '' },
      }
    );
  } catch (err) {
    const attempts = (record.attempts ?? 0) + 1;
    const nextAvailable = new Date(Date.now() + Math.min(60_000 * attempts, 300_000));
    await col.updateOne(
      { _id: outboxId, 'lease.holder': leaseHolder },
      {
        $set: {
          state: attempts >= 5 ? 'dead' : 'pending',
          attempts,
          availableAt: nextAvailable,
          lastError: { message: err instanceof Error ? err.message : String(err) },
          updatedAt: new Date(),
        },
        $unset: { lease: '' },
      }
    );
  }
}

/**
 * Write + immediately dispatch an outbox event.
 * Best-effort: if Inngest is unreachable the record stays pending for
 * the reconciliation scanner to retry.
 */
export async function writeAndDispatch(record: OutboxRecord): Promise<void> {
  const outboxId = await writeOutboxEvent(record);
  // Fire-and-forget; don't throw on dispatch failure
  dispatchOutboxEvent(outboxId).catch(() => {
    // Reconciler will retry
  });
}


/**
 * Reconcile pending/expired-lease outbox records (F14).
 * Queries pending records past `availableAt` or leased records past `lease.until`,
 * resets expired leases to pending, and dispatches bounded batches.
 */
export async function reconcilePendingOutbox(limit = 20): Promise<number> {
  const db = await getDb();
  const col = db.collection<OutboxDocument>(COLLECTIONS.OUTBOX);
  const now = new Date();

  // Reclaim expired leases first
  await col.updateMany(
    {
      state: 'leased',
      'lease.until': { $lte: now },
    },
    {
      $set: { state: 'pending', updatedAt: now },
      $unset: { lease: '' },
    }
  );

  const due = await col
    .find({
      state: 'pending',
      availableAt: { $lte: now },
    })
    .sort({ availableAt: 1 })
    .limit(limit)
    .toArray();

  for (const record of due) {
    await dispatchOutboxEvent(record._id);
  }

  return due.length;
}
