/**
 * Caption extraction and V04 override validation (API_DESIGN §8).
 *
 * Rules:
 * - Caption spans are half-open Unicode code-point offsets [sourceStart, sourceEnd)
 *   in the scene's original narration (Array.from(str) code points, not UTF-16).
 * - Maximum 100 overrides/video, 200 characters/override.
 * - No overlapping spans within a scene, no unknown scenes, no mismatched speechFingerprint.
 * - Semantic changes (altering spoken words) return CAPTION_MEANING_CHANGE so the
 *   creator is directed back to Storyboard to revise narration.
 */
import crypto from 'node:crypto';
import { VideoDocument } from '../db/schema';

export interface CaptionSpanItem {
  id: string;
  sourceStart: number;
  sourceEnd: number;
  text: string;
  startFrame: number;
  endFrame: number;
}

export interface VideoCaptionScene {
  sceneId: string;
  speechFingerprint: string;
  narrationText: string;
  captions: CaptionSpanItem[];
}

export interface CaptionOverrideInput {
  sceneId: string;
  speechFingerprint: string;
  sourceStart: number;
  sourceEnd: number;
  displayText: string;
}

export type ValidateOverridesResult =
  | { valid: true; normalizedOverrides: CaptionOverrideInput[] }
  | {
      valid: false;
      error: 'INVALID_SPAN' | 'CAPTION_MEANING_CHANGE';
      message: string;
    };

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Normalize text to spoken-word tokens (ignoring punctuation, casing, and whitespace)
 * to detect semantic/spoken meaning changes vs display formatting edits.
 */
function normalizeSpokenTokens(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract caption scenes from a VideoDocument's renderSpec.
 * Applies any stored `captionOverrides` on top of the base narration spans.
 */
export function extractCaptionScenes(video: VideoDocument): VideoCaptionScene[] {
  const spec = (video.renderSpec ?? {}) as Record<string, unknown>;
  const plan = (spec.editablePlan ?? {}) as Record<string, unknown>;
  const rawScenes = Array.isArray(spec.scenes)
    ? (spec.scenes as Array<Record<string, unknown>>)
    : Array.isArray(plan.scenes)
      ? (plan.scenes as Array<Record<string, unknown>>)
      : [
          {
            id: 'scene_1',
            narrationText:
              typeof spec.narrationText === 'string' && spec.narrationText.trim()
                ? spec.narrationText
                : 'Welcome to this visual explainer.',
          },
        ];

  const existingOverrides = Array.isArray(spec.captionOverrides)
    ? (spec.captionOverrides as CaptionOverrideInput[])
    : [];

  return rawScenes.map((scene, idx) => {
    const sceneId =
      typeof scene.id === 'string' && scene.id ? scene.id : `scene_${idx + 1}`;
    const narrationText =
      typeof scene.narrationText === 'string' && scene.narrationText
        ? scene.narrationText
        : typeof scene.caption === 'string' && scene.caption
          ? scene.caption
          : `Scene ${idx + 1} narration.`;
    const speechFingerprint =
      typeof scene.speechFingerprint === 'string' && scene.speechFingerprint
        ? scene.speechFingerprint
        : sha256(`${sceneId}:${narrationText}`);

    const codePoints = Array.from(narrationText);
    const totalLen = codePoints.length;

    const sceneOverrides = existingOverrides.filter((o) => o.sceneId === sceneId);
    const captions: CaptionSpanItem[] =
      sceneOverrides.length > 0
        ? sceneOverrides.map((ov, oIdx) => ({
            id: `cap_${sceneId}_${oIdx + 1}`,
            sourceStart: ov.sourceStart,
            sourceEnd: ov.sourceEnd,
            text: ov.displayText,
            startFrame: oIdx * 90,
            endFrame: (oIdx + 1) * 90,
          }))
        : [
            {
              id: `cap_${sceneId}_1`,
              sourceStart: 0,
              sourceEnd: totalLen,
              text: narrationText,
              startFrame: 0,
              endFrame: 90,
            },
          ];

    return {
      sceneId,
      speechFingerprint,
      narrationText,
      captions,
    };
  });
}

/**
 * Validate V04 caption overrides against extracted video scenes.
 */
export function validateCaptionOverrides(
  scenes: VideoCaptionScene[],
  overrides: unknown
): ValidateOverridesResult {
  if (!Array.isArray(overrides) || overrides.length === 0) {
    return {
      valid: false,
      error: 'INVALID_SPAN',
      message: 'overrides must be a non-empty array.',
    };
  }

  if (overrides.length > 100) {
    return {
      valid: false,
      error: 'INVALID_SPAN',
      message: 'Maximum 100 caption overrides per video.',
    };
  }

  const sceneMap = new Map(scenes.map((s) => [s.sceneId, s]));
  const spansByScene = new Map<string, Array<{ start: number; end: number }>>();
  const normalized: CaptionOverrideInput[] = [];

  for (let i = 0; i < overrides.length; i++) {
    const raw = overrides[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') {
      return { valid: false, error: 'INVALID_SPAN', message: `Override at index ${i} must be an object.` };
    }

    const { sceneId, speechFingerprint, sourceStart, sourceEnd, displayText } = raw;

    if (typeof sceneId !== 'string' || !sceneMap.has(sceneId)) {
      return { valid: false, error: 'INVALID_SPAN', message: `Unknown sceneId: ${String(sceneId)}.` };
    }

    const scene = sceneMap.get(sceneId)!;
    if (typeof speechFingerprint !== 'string' || speechFingerprint !== scene.speechFingerprint) {
      return {
        valid: false,
        error: 'INVALID_SPAN',
        message: `Mismatched speechFingerprint for scene ${sceneId}.`,
      };
    }

    const codePoints = Array.from(scene.narrationText);
    if (
      typeof sourceStart !== 'number' ||
      typeof sourceEnd !== 'number' ||
      !Number.isInteger(sourceStart) ||
      !Number.isInteger(sourceEnd) ||
      sourceStart < 0 ||
      sourceEnd > codePoints.length ||
      sourceStart >= sourceEnd
    ) {
      return {
        valid: false,
        error: 'INVALID_SPAN',
        message: `Invalid code-point span [${String(sourceStart)}, ${String(sourceEnd)}) for scene ${sceneId}.`,
      };
    }

    if (typeof displayText !== 'string' || displayText.trim().length === 0 || displayText.length > 200) {
      return {
        valid: false,
        error: 'INVALID_SPAN',
        message: 'displayText must be a non-empty string up to 200 characters.',
      };
    }

    // Check overlapping spans within the same scene
    const existing = spansByScene.get(sceneId) ?? [];
    for (const span of existing) {
      if (sourceStart < span.end && sourceEnd > span.start) {
        return {
          valid: false,
          error: 'INVALID_SPAN',
          message: `Overlapping caption spans in scene ${sceneId}.`,
        };
      }
    }
    existing.push({ start: sourceStart, end: sourceEnd });
    spansByScene.set(sceneId, existing);

    // Check semantic meaning change against original narration code-point slice
    const originalSlice = codePoints.slice(sourceStart, sourceEnd).join('');
    if (normalizeSpokenTokens(originalSlice) !== normalizeSpokenTokens(displayText)) {
      return {
        valid: false,
        error: 'CAPTION_MEANING_CHANGE',
        message:
          'This edit changes spoken words rather than caption formatting. Return to Storyboard to revise narration.',
      };
    }

    normalized.push({
      sceneId,
      speechFingerprint,
      sourceStart,
      sourceEnd,
      displayText,
    });
  }

  return { valid: true, normalizedOverrides: normalized };
}
