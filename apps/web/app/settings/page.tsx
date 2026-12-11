import React from 'react';
import Link from 'next/link';
import PreferencesForm from '@/components/preferences/PreferencesForm';

export const metadata = {
  title: 'Personal Preferences · NamasteVideo.ai',
  robots: { index: false, follow: false },
};

export default function SettingsPage() {
  return (
    <div style={{ padding: '40px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '28px', flexWrap: 'wrap', gap: '16px' }}>
        <div>
          <span className="eyebrow">Personal Workspace</span>
          <h1 style={{ fontSize: 'clamp(1.75rem, 3.5vw, 2.5rem)', margin: '8px 0 4px' }}>
            Preferences
          </h1>
          <p className="lede" style={{ marginBottom: 0 }}>
            Configure your timezone and default voice for future projects.
          </p>
        </div>
        <Link href="/dashboard" className="button button--secondary">
          ← My Videos
        </Link>
      </div>

      <PreferencesForm />
    </div>
  );
}
