/**
 * Personal preferences repository (preferences collection).
 *
 * Implements P08 GET /api/preferences and P09 PATCH /api/preferences:
 * - Validates IANA timezone identifiers via Intl.DateTimeFormat
 * - Validates defaultVoicePreset against auditioned voices
 * - Enforces CAS expectedRevision (REVISION_CONFLICT)
 * - Updating defaultVoicePreset affects future projects only; existing
 *   project drafts keep their snapshotted voicePreset.
 */
import crypto from 'node:crypto';
import { getDb } from '../client';
import { COLLECTIONS, PreferencesDocument } from '../schema';
import { AUDITIONED_VOICES } from '../../../app/api/voices/route';

export interface PreferencesView {
  revision: number;
  timezone: string;
  defaultVoicePreset: string;
}

const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const DEFAULT_VOICE_PRESET = 'daniel-test';

export function isValidIanaTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 100) {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function toPreferencesView(doc: PreferencesDocument): PreferencesView {
  return {
    revision: doc.revision,
    timezone: doc.timezone,
    defaultVoicePreset: doc.defaultVoicePreset,
  };
}

export async function getOrCreatePreferences(ownerId: string): Promise<PreferencesView> {
  const db = await getDb();
  const col = db.collection<PreferencesDocument>(COLLECTIONS.PREFERENCES);

  const existing = await col.findOne({ ownerId });
  if (existing) {
    return toPreferencesView(existing);
  }

  const now = new Date();
  const doc: PreferencesDocument = {
    _id: `pref_${crypto.randomBytes(12).toString('hex')}`,
    schemaVersion: 1,
    ownerId,
    revision: 1,
    timezone: DEFAULT_TIMEZONE,
    defaultVoicePreset: DEFAULT_VOICE_PRESET,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await col.insertOne(doc);
    return toPreferencesView(doc);
  } catch {
    // Handle concurrent first-read race cleanly
    const raceDoc = await col.findOne({ ownerId });
    if (raceDoc) return toPreferencesView(raceDoc);
    throw new Error('Failed to initialize user preferences.');
  }
}

export type UpdatePreferencesResult =
  | { success: true; preferences: PreferencesView }
  | {
      success: false;
      error: 'REVISION_CONFLICT' | 'INVALID_TIMEZONE' | 'VOICE_UNAVAILABLE' | 'VALIDATION_FAILED';
      message: string;
      currentRevision?: number;
    };

export async function updatePreferences(params: {
  ownerId: string;
  expectedRevision: number;
  timezone?: unknown;
  defaultVoicePreset?: unknown;
}): Promise<UpdatePreferencesResult> {
  const { ownerId, expectedRevision, timezone, defaultVoicePreset } = params;

  if (timezone === undefined && defaultVoicePreset === undefined) {
    return {
      success: false,
      error: 'VALIDATION_FAILED',
      message: 'At least one of timezone or defaultVoicePreset must be provided.',
    };
  }

  const updates: Partial<PreferencesDocument> = {};

  if (timezone !== undefined) {
    if (!isValidIanaTimezone(timezone)) {
      return {
        success: false,
        error: 'INVALID_TIMEZONE',
        message: `"${String(timezone)}" is not a valid IANA timezone.`,
      };
    }
    updates.timezone = timezone;
  }

  if (defaultVoicePreset !== undefined) {
    const validVoice =
      typeof defaultVoicePreset === 'string' &&
      AUDITIONED_VOICES.some((v) => v.preset === defaultVoicePreset);
    if (!validVoice) {
      return {
        success: false,
        error: 'VOICE_UNAVAILABLE',
        message: `Voice preset "${String(defaultVoicePreset)}" is not available.`,
      };
    }
    updates.defaultVoicePreset = defaultVoicePreset;
  }

  const current = await getOrCreatePreferences(ownerId);
  if (current.revision !== expectedRevision) {
    return {
      success: false,
      error: 'REVISION_CONFLICT',
      message: `Preferences changed in another session. Current revision: ${current.revision}.`,
      currentRevision: current.revision,
    };
  }

  const db = await getDb();
  const col = db.collection<PreferencesDocument>(COLLECTIONS.PREFERENCES);
  const now = new Date();

  const updated = await col.findOneAndUpdate(
    { ownerId, revision: expectedRevision },
    {
      $set: { ...updates, updatedAt: now },
      $inc: { revision: 1 },
    },
    { returnDocument: 'after' }
  );

  if (!updated) {
    const latest = await col.findOne({ ownerId });
    return {
      success: false,
      error: 'REVISION_CONFLICT',
      message: 'Preferences changed concurrently.',
      currentRevision: latest?.revision,
    };
  }

  return { success: true, preferences: toPreferencesView(updated) };
}
