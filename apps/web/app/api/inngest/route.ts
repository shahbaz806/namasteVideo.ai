/**
 * Inngest serve route — /api/inngest
 *
 * This Next.js App Router handler registers all Inngest functions and
 * verifies the Inngest signing key on incoming webhook callbacks.
 *
 * API_DESIGN §426: "Official signed Inngest handler with pinned SDK;
 * event body {eventId,jobId} or {eventId,intentId} only."
 *
 * SYSTEM_DESIGN: workers load records and derive ownership from persisted
 * state. Event owner values are ignored for authorization.
 */
import { serve } from 'inngest/next';
import { inngest } from '../../../lib/inngest/client';
import { videoGenerationFunction } from '../../../lib/inngest/functions/videoGeneration';

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [videoGenerationFunction],
  ...(process.env.INNGEST_SIGNING_KEY
    ? { signingKey: process.env.INNGEST_SIGNING_KEY }
    : {}),
});
