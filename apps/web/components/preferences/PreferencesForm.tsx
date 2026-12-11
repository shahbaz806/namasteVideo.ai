'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';

interface PreferencesState {
  revision: number;
  timezone: string;
  defaultVoicePreset: string;
}

interface VoiceOption {
  preset: string;
  label: string;
  accent: string;
  testOnly: boolean;
}

const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'America/New_York',
  'America/Los_Angeles',
  'America/Chicago',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'UTC',
];

export default function PreferencesForm() {
  const [prefs, setPrefs] = useState<PreferencesState | null>(null);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [defaultVoicePreset, setDefaultVoicePreset] = useState('daniel-test');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [prefRes, voiceRes] = await Promise.all([
        fetch('/api/preferences', { cache: 'no-store' }),
        fetch('/api/voices', { cache: 'no-store' }),
      ]);
      const prefJson = await prefRes.json();
      const voiceJson = await voiceRes.json();
      if (!prefRes.ok) {
        setLoadError(prefJson?.error?.message || 'Failed to load preferences.');
        return;
      }
      const p = prefJson.data as PreferencesState;
      setPrefs(p);
      setTimezone(p.timezone);
      setDefaultVoicePreset(p.defaultVoicePreset);
      if (voiceRes.ok && Array.isArray(voiceJson?.data?.voices)) {
        setVoices(voiceJson.data.voices);
      }
    } catch {
      setLoadError('Network error while loading preferences.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prefs) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const res = await fetch('/api/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: prefs.revision,
          timezone: timezone.trim(),
          defaultVoicePreset,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatusMessage({
          kind: 'error',
          text: json?.error?.message || 'Failed to save preferences.',
        });
        return;
      }
      const updated = json.data as PreferencesState;
      setPrefs(updated);
      setTimezone(updated.timezone);
      setDefaultVoicePreset(updated.defaultVoicePreset);
      setStatusMessage({
        kind: 'success',
        text: 'Preferences saved. New defaults apply to future projects only.',
      });
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error while saving preferences.' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div
        style={{
          padding: '40px 24px',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          color: 'var(--muted)',
          textAlign: 'center',
        }}
      >
        Loading preferences…
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        style={{
          padding: '24px',
          background: 'var(--surface)',
          border: '1px solid rgba(224,108,117,0.4)',
          borderRadius: 'var(--radius)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ color: '#E06C75' }}>{loadError}</span>
        <button type="button" className="button button--secondary" onClick={loadData}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        padding: '28px',
        maxWidth: '640px',
        display: 'flex',
        flexDirection: 'column',
        gap: '20px',
      }}
    >
      <div>
        <label htmlFor="pref-timezone" style={{ display: 'block', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
          Default Timezone (IANA)
        </label>
        <p style={{ margin: '0 0 8px', fontSize: '13px', color: 'var(--muted)' }}>
          Used when scheduling Instagram publications and displaying timestamps.
        </p>
        <input
          id="pref-timezone"
          list="iana-timezones"
          type="text"
          value={timezone}
          onChange={(e) => setTimezone(e.target.value)}
          required
          style={{
            width: '100%',
            padding: '10px 12px',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
            background: 'var(--canvas)',
            color: 'var(--text)',
            fontSize: '14px',
          }}
        />
        <datalist id="iana-timezones">
          {COMMON_TIMEZONES.map((tz) => (
            <option key={tz} value={tz} />
          ))}
        </datalist>
      </div>

      <div>
        <label htmlFor="pref-voice" style={{ display: 'block', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
          Default Future-Project Voice
        </label>
        <p style={{ margin: '0 0 8px', fontSize: '13px', color: 'var(--muted)' }}>
          Pre-selected when you create a new video project. Existing projects keep their current voice.
        </p>
        <select
          id="pref-voice"
          value={defaultVoicePreset}
          onChange={(e) => setDefaultVoicePreset(e.target.value)}
          style={{
            width: '100%',
            padding: '10px 12px',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
            background: 'var(--canvas)',
            color: 'var(--text)',
            fontSize: '14px',
          }}
        >
          {(voices.length > 0
            ? voices
            : [{ preset: 'daniel-test', label: 'Daniel', accent: 'British English', testOnly: true }]
          ).map((v) => (
            <option key={v.preset} value={v.preset}>
              {v.label} ({v.accent}){v.testOnly ? ' · Test' : ''}
            </option>
          ))}
        </select>
      </div>

      {statusMessage && (
        <div
          role="status"
          style={{
            padding: '10px 14px',
            borderRadius: 'var(--radius)',
            fontSize: '13px',
            color: statusMessage.kind === 'error' ? '#E06C75' : '#58C48B',
            background:
              statusMessage.kind === 'error'
                ? 'rgba(224,108,117,0.12)'
                : 'rgba(88,196,139,0.12)',
            border: `1px solid ${
              statusMessage.kind === 'error' ? 'rgba(224,108,117,0.35)' : 'rgba(88,196,139,0.35)'
            }`,
          }}
        >
          {statusMessage.text}
        </div>
      )}

      <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="submit" className="button" disabled={saving}>
          {saving ? 'Saving…' : 'Save Preferences'}
        </button>
        <Link href="/dashboard" className="button button--secondary">
          Back to My Videos
        </Link>
        {prefs && (
          <span style={{ marginLeft: 'auto', fontSize: '12px', color: 'var(--muted)' }}>
            Revision {prefs.revision}
          </span>
        )}
      </div>
    </form>
  );
}
