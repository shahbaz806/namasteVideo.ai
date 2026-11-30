/**
 * Inngest client singleton.
 *
 * SYSTEM_DESIGN: Inngest delivers at-least-once workflow execution.
 * MongoDB remains the authoritative source of business state; Inngest is
 * the step-execution and retry coordinator only.
 *
 * Environment:
 *   INNGEST_EVENT_KEY  – required in production; dev mode works without it
 *   INNGEST_SIGNING_KEY – used by the serve handler to verify webhooks
 */
import { Inngest } from 'inngest';

/** Narrow payload types for every event we send or receive. */
export type VideoGenerationRequestedEvent = {
  name: 'video/generation.requested';
  data: {
    jobId: string;
    projectId: string;
    ownerId: string;
  };
};

export type VideoGenerationCancelEvent = {
  name: 'video/generation.cancel';
  data: {
    jobId: string;
    projectId: string;
    ownerId: string;
  };
};

export type JobOutboxDispatchEvent = {
  name: 'job/outbox.dispatch';
  data: {
    outboxId: string;
    jobId: string;
    eventType: string;
  };
};

export type AppEvent =
  | VideoGenerationRequestedEvent
  | VideoGenerationCancelEvent
  | JobOutboxDispatchEvent;

/**
 * Shared Inngest client.
 * - id must be stable across deployments; it is used for function grouping.
 * - eventKey is optional in local dev (Inngest Dev Server auto-authenticates).
 */
export const inngest = new Inngest({
  id: 'namaste-video-ai',
  ...(process.env.INNGEST_EVENT_KEY
    ? { eventKey: process.env.INNGEST_EVENT_KEY }
    : {}),
});
