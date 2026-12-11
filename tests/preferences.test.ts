/**
 * F17 — Personal preferences UI/API tests.
 *
 * Covers:
 * 1. P08 GET /api/preferences returns defaults and enforces auth
 * 2. P09 PATCH /api/preferences validates INVALID_TIMEZONE, VOICE_UNAVAILABLE, REVISION_CONFLICT
 * 3. P09 updates timezone and defaultVoicePreset without altering existing project drafts,
 *    while new projects inherit the updated defaultVoicePreset
 * 4. /settings page carries noindex metadata
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { provisionUser } from '../apps/web/lib/auth/admission';
import { getDb, closeMongoClient } from '../apps/web/lib/db/client';
import { POST as createProjectRoute } from '../apps/web/app/api/projects/route';
import { GET as getDraftRoute } from '../apps/web/app/api/projects/[id]/draft/route';
import {
  GET as getPreferencesRoute,
  PATCH as patchPreferencesRoute,
} from '../apps/web/app/api/preferences/route';
import { metadata as settingsMetadata } from '../apps/web/app/settings/page';

let userA: { id: string; email: string };

function randomIdempKey() {
  return `idemp_${crypto.randomUUID()}`;
}

describe('F17: Personal Preferences UI/API', () => {
  before(async () => {
    await getDb();
    const ts = Date.now();
    const provA = await provisionUser({
      email: `f17-user-a-${ts}@example.com`,
      password: 'SecurePassword123!',
      name: 'F17 User A',
      operatorRef: 'test-runner',
    });
    userA = { id: provA.userId, email: provA.email };
  });

  after(async () => {
    await closeMongoClient();
  });

  it('1. P08 GET /api/preferences enforces auth and returns provisioned defaults', async () => {
    const anonRes = await getPreferencesRoute(new NextRequest('http://localhost:3000/api/preferences'));
    assert.equal(anonRes.status, 401);

    const res = await getPreferencesRoute(
      new NextRequest('http://localhost:3000/api/preferences', {
        headers: { 'x-test-user-id': userA.id },
      })
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.data.revision, 1);
    assert.equal(json.data.timezone, 'Asia/Kolkata');
    assert.equal(json.data.defaultVoicePreset, 'daniel-test');
  });

  it('2. P09 validates INVALID_TIMEZONE, VOICE_UNAVAILABLE, and REVISION_CONFLICT', async () => {
    const badTzRes = await patchPreferencesRoute(
      new NextRequest('http://localhost:3000/api/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-test-user-id': userA.id },
        body: JSON.stringify({ expectedRevision: 1, timezone: 'Mars/Olympus_Mons' }),
      })
    );
    assert.equal(badTzRes.status, 422);
    assert.equal((await badTzRes.json()).error.code, 'INVALID_TIMEZONE');

    const badVoiceRes = await patchPreferencesRoute(
      new NextRequest('http://localhost:3000/api/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-test-user-id': userA.id },
        body: JSON.stringify({ expectedRevision: 1, defaultVoicePreset: 'nonexistent-voice' }),
      })
    );
    assert.equal(badVoiceRes.status, 422);
    assert.equal((await badVoiceRes.json()).error.code, 'VOICE_UNAVAILABLE');

    const conflictRes = await patchPreferencesRoute(
      new NextRequest('http://localhost:3000/api/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-test-user-id': userA.id },
        body: JSON.stringify({ expectedRevision: 99, timezone: 'UTC' }),
      })
    );
    assert.equal(conflictRes.status, 409);
    const conflictJson = await conflictRes.json();
    assert.equal(conflictJson.error.code, 'REVISION_CONFLICT');
    assert.equal(conflictJson.error.details.currentRevision, 1);
  });

  it('3. P09 updates preferences for future projects only without altering existing projects', async () => {
    // Create Project 1 while defaultVoicePreset is 'daniel-test'
    const p1Res = await createProjectRoute(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ title: 'Existing Project Before Pref Change' }),
      })
    );
    assert.equal(p1Res.status, 201);
    const p1Id = (await p1Res.json()).data.id;

    // Update preferences to America/New_York + indian-english-female
    const patchRes = await patchPreferencesRoute(
      new NextRequest('http://localhost:3000/api/preferences', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-test-user-id': userA.id },
        body: JSON.stringify({
          expectedRevision: 1,
          timezone: 'America/New_York',
          defaultVoicePreset: 'indian-english-female',
        }),
      })
    );
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.data.revision, 2);
    assert.equal(patchJson.data.timezone, 'America/New_York');
    assert.equal(patchJson.data.defaultVoicePreset, 'indian-english-female');

    // Existing Project 1 still has 'daniel-test'
    const d1Res = await getDraftRoute(
      new NextRequest(`http://localhost:3000/api/projects/${p1Id}/draft`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: p1Id }) }
    );
    assert.equal(d1Res.status, 200);
    assert.equal((await d1Res.json()).data.voicePreset, 'daniel-test');

    // New Project 2 inherits 'indian-english-female'
    const p2Res = await createProjectRoute(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomIdempKey(),
          'x-test-user-id': userA.id,
        },
        body: JSON.stringify({ title: 'Future Project After Pref Change' }),
      })
    );
    assert.equal(p2Res.status, 201);
    const p2Id = (await p2Res.json()).data.id;

    const d2Res = await getDraftRoute(
      new NextRequest(`http://localhost:3000/api/projects/${p2Id}/draft`, {
        headers: { 'x-test-user-id': userA.id },
      }),
      { params: Promise.resolve({ id: p2Id }) }
    );
    assert.equal(d2Res.status, 200);
    assert.equal((await d2Res.json()).data.voicePreset, 'indian-english-female');
  });

  it('4. Settings page carries noindex metadata', () => {
    assert.deepEqual(settingsMetadata.robots, { index: false, follow: false });
  });
});
