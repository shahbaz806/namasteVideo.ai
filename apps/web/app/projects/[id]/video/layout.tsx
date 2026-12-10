import React from 'react';
import Link from 'next/link';
import { StepIndicator } from '../../../../components/editor';

interface VideoLayoutProps {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}

export default async function VideoLayout({ children, params }: VideoLayoutProps) {
  const { id: projectId } = await params;

  return (
    <div style={{ padding: '32px 0 60px' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '28px',
          paddingBottom: '20px',
          borderBottom: '1px solid var(--border)',
          flexWrap: 'wrap',
          gap: '16px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <Link
            href="/dashboard"
            className="button button--secondary"
            style={{ fontSize: '13px', minHeight: '36px', padding: '6px 14px' }}
          >
            ← My Videos
          </Link>
          <span style={{ color: 'var(--muted)', fontSize: '14px' }}>
            Project <code style={{ color: 'var(--text)' }}>{projectId}</code>
          </span>
        </div>

        <StepIndicator
          projectId={projectId}
          currentStep="video"
          hasStoryboard={true}
          hasVideo={true}
        />
      </div>

      {children}
    </div>
  );
}
