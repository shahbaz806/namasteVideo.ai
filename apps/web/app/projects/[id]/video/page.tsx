import React from 'react';
import VideoReviewWorkspace from '@/components/video/VideoReviewWorkspace';

interface VideoPageProps {
  params: Promise<{ id: string }>;
}

export const metadata = {
  title: 'Video Review & Approval · NamasteVideo.ai',
  robots: { index: false, follow: false },
};

export default async function VideoPage({ params }: VideoPageProps) {
  const { id: projectId } = await params;
  return <VideoReviewWorkspace projectId={projectId} />;
}
