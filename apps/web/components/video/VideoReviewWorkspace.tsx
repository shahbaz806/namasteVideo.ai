'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';

export interface VideoReviewItem {
  id: string;
  projectId: string;
  storyboardId: string;
  parentVideoId: string | null;
  state: 'building' | 'validating' | 'ready_for_review' | 'approved' | 'failed';
  renderSpecHash: string;
  outputHash: string | null;
  outputAssetId: string | null;
  durationSeconds: number | null;
  width: 1080;
  height: 1920;
  fps: 30;
  voice: {
    preset: string;
    label: string;
    accent: string;
    testOnly: boolean;
  };
  qa: {
    passed: boolean;
    checks: Record<string, boolean>;
  } | null;
  approvalId: string | null;
  createdAt: string;
}

interface MediaAccessResponse {
  url: string;
  expiresAt: string;
  contentType: string;
  bytes: number;
}

const STATE_LABELS: Record<VideoReviewItem['state'], { label: string; color: string; bg: string }> = {
  building: { label: 'Building', color: '#E58C33', bg: 'rgba(229,140,51,0.14)' },
  validating: { label: 'Validating', color: '#E58C33', bg: 'rgba(229,140,51,0.14)' },
  ready_for_review: { label: 'Ready for review', color: '#F5EFE6', bg: 'rgba(245,239,230,0.12)' },
  approved: { label: 'Approved', color: '#58C48B', bg: 'rgba(88,196,139,0.15)' },
  failed: { label: 'Failed', color: '#E06C75', bg: 'rgba(224,108,117,0.15)' },
};

function makeIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export default function VideoReviewWorkspace({ projectId }: { projectId: string }) {
  const [videos, setVideos] = useState<VideoReviewItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewExpiresAt, setPreviewExpiresAt] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [actionBusy, setActionBusy] = useState<'approve' | 'download' | 'captions' | 'regenerate' | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'success' | 'error'; text: string; needsStoryboard?: boolean } | null>(
    null
  );

  const [captionScenes, setCaptionScenes] = useState<
    Array<{
      sceneId: string;
      speechFingerprint: string;
      captions: Array<{ id: string; sourceStart: number; sourceEnd: number; text: string }>;
    }>
  >([]);
  const [captionEdits, setCaptionEdits] = useState<Record<string, string>>({});
  const [captionsLoading, setCaptionsLoading] = useState(false);

  const selectedVideo = videos.find((v) => v.id === selectedId) ?? null;

  const loadVideos = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/videos`, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        setLoadError(json?.error?.message || 'Failed to load video versions.');
        return;
      }
      const list: VideoReviewItem[] = Array.isArray(json.data) ? json.data : [];
      setVideos(list);
      setSelectedId((prev) => {
        if (prev && list.some((v) => v.id === prev)) return prev;
        const firstReady = list.find((v) => v.state === 'approved' || v.state === 'ready_for_review');
        return (firstReady ?? list[0])?.id ?? null;
      });
    } catch {
      setLoadError('Network error while loading video versions.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    loadVideos();
  }, [loadVideos]);

  const requestMediaGrant = useCallback(
    async (assetId: string, purpose: 'preview' | 'download'): Promise<MediaAccessResponse | null> => {
      const res = await fetch(`/api/assets/${assetId}/access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.error?.message || `Unable to obtain ${purpose} access.`);
      }
      return (json.data ?? json) as MediaAccessResponse;
    },
    []
  );

  // Fetch short-lived preview grant whenever selected ready/approved video changes
  const refreshPreview = useCallback(
    async (video: VideoReviewItem | null) => {
      setPreviewUrl(null);
      setPreviewExpiresAt(null);
      setPreviewError(null);

      if (!video || !video.outputAssetId) return;
      if (video.state !== 'ready_for_review' && video.state !== 'approved') return;

      setPreviewLoading(true);
      try {
        const grant = await requestMediaGrant(video.outputAssetId, 'preview');
        if (grant) {
          setPreviewUrl(grant.url);
          setPreviewExpiresAt(grant.expiresAt);
        }
      } catch (err) {
        setPreviewError(err instanceof Error ? err.message : 'Preview unavailable.');
      } finally {
        setPreviewLoading(false);
      }
    },
    [requestMediaGrant]
  );

  useEffect(() => {
    refreshPreview(selectedVideo);
  }, [selectedVideo?.id, selectedVideo?.outputAssetId, selectedVideo?.state, refreshPreview]);

  useEffect(() => {
    if (!selectedVideo || (selectedVideo.state !== 'ready_for_review' && selectedVideo.state !== 'approved')) {
      setCaptionScenes([]);
      setCaptionEdits({});
      return;
    }
    let cancelled = false;
    setCaptionsLoading(true);
    fetch(`/api/videos/${selectedVideo.id}/captions`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        const scenes = Array.isArray(json?.data?.scenes) ? json.data.scenes : [];
        setCaptionScenes(scenes);
        const edits: Record<string, string> = {};
        for (const s of scenes) {
          for (const c of s.captions) {
            edits[c.id] = c.text;
          }
        }
        setCaptionEdits(edits);
      })
      .catch(() => {
        if (!cancelled) setCaptionScenes([]);
      })
      .finally(() => {
        if (!cancelled) setCaptionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedVideo?.id, selectedVideo?.state]);

  const handleSaveCaptions = async () => {
    if (!selectedVideo) return;
    setActionBusy('captions');
    setStatusMessage(null);
    try {
      const overrides = captionScenes.flatMap((s) =>
        s.captions
          .filter((c) => (captionEdits[c.id] ?? c.text) !== c.text)
          .map((c) => ({
            sceneId: s.sceneId,
            speechFingerprint: s.speechFingerprint,
            sourceStart: c.sourceStart,
            sourceEnd: c.sourceEnd,
            displayText: captionEdits[c.id] ?? c.text,
          }))
      );
      if (overrides.length === 0) {
        setStatusMessage({ kind: 'error', text: 'No caption formatting changes to apply.' });
        return;
      }
      const res = await fetch(`/api/videos/${selectedVideo.id}/captions`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': makeIdempotencyKey('vid_cap'),
        },
        body: JSON.stringify({
          expectedRenderSpecHash: selectedVideo.renderSpecHash,
          overrides,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatusMessage({
          kind: 'error',
          text: json?.error?.message || 'Caption update failed.',
          needsStoryboard: json?.error?.code === 'CAPTION_MEANING_CHANGE',
        });
        return;
      }
      setStatusMessage({
        kind: 'success',
        text: 'Caption rerender queued. Previous video output remains available below.',
      });
      await loadVideos();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error while updating captions.' });
    } finally {
      setActionBusy(null);
    }
  };

  const handleRegenerate = async () => {
    if (!selectedVideo) return;
    setActionBusy('regenerate');
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/videos/${selectedVideo.id}/regenerate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': makeIdempotencyKey('vid_regen'),
        },
        body: JSON.stringify({ expectedRenderSpecHash: selectedVideo.renderSpecHash }),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatusMessage({
          kind: 'error',
          text: json?.error?.message || 'Regenerate failed.',
        });
        return;
      }
      setStatusMessage({
        kind: 'success',
        text: 'New video generation queued. Previous version is preserved.',
      });
      await loadVideos();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error while regenerating video.' });
    } finally {
      setActionBusy(null);
    }
  };

  const handleDownload = async () => {
    if (!selectedVideo?.outputAssetId) return;
    setActionBusy('download');
    setStatusMessage(null);
    try {
      const grant = await requestMediaGrant(selectedVideo.outputAssetId, 'download');
      if (!grant) return;
      const anchor = document.createElement('a');
      anchor.href = grant.url;
      anchor.download = `namastevideo-${selectedVideo.id}.mp4`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setStatusMessage({ kind: 'success', text: 'Download started using a fresh 10-minute access grant.' });
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Download failed.',
      });
    } finally {
      setActionBusy(null);
    }
  };

  const handleApprove = async () => {
    if (!selectedVideo || !selectedVideo.outputHash) return;
    setActionBusy('approve');
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/videos/${selectedVideo.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': makeIdempotencyKey('vid_approve'),
        },
        body: JSON.stringify({
          expectedOutputHash: selectedVideo.outputHash,
          expectedRenderSpecHash: selectedVideo.renderSpecHash,
          approve: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatusMessage({
          kind: 'error',
          text: json?.error?.message || 'Approval failed.',
        });
        return;
      }
      setStatusMessage({
        kind: 'success',
        text: `Video ${selectedVideo.id} approved for publishing.`,
      });
      await loadVideos();
    } catch {
      setStatusMessage({ kind: 'error', text: 'Network error while approving video.' });
    } finally {
      setActionBusy(null);
    }
  };

  if (loading) {
    return (
      <div
        style={{
          padding: '48px 24px',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          textAlign: 'center',
          color: 'var(--muted)',
        }}
      >
        Loading video versions…
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        style={{
          padding: '32px 24px',
          background: 'var(--surface)',
          border: '1px solid rgba(224,108,117,0.45)',
          borderRadius: 'var(--radius)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <p style={{ margin: 0, color: '#E06C75' }}>{loadError}</p>
        <button type="button" className="button button--secondary" onClick={loadVideos}>
          Retry
        </button>
      </div>
    );
  }

  if (videos.length === 0) {
    return (
      <div
        style={{
          padding: '48px 24px',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          textAlign: 'center',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: '20px', color: 'var(--text)' }}>
          No rendered video versions yet
        </h2>
        <p style={{ margin: '0 0 20px', color: 'var(--muted)', fontSize: '14px' }}>
          Approve your storyboard and launch a generation to review and download the rendered MP4 here.
        </p>
        <Link href={`/projects/${projectId}/storyboard`} className="button">
          Go to Storyboard
        </Link>
      </div>
    );
  }

  const stateMeta = selectedVideo ? STATE_LABELS[selectedVideo.state] : null;
  const isPlayable =
    selectedVideo &&
    (selectedVideo.state === 'ready_for_review' || selectedVideo.state === 'approved') &&
    Boolean(selectedVideo.outputAssetId);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(280px, 0.9fr)', gap: '24px', alignItems: 'start' }}>
      {/* Left: Player + Action Bar */}
      <section
        aria-label="Video player and approval"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          padding: '24px',
        }}
      >
        {selectedVideo && (
          <>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                marginBottom: '18px',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <h1 style={{ margin: '0 0 4px', fontSize: '20px', color: 'var(--text)' }}>
                  Video Review
                </h1>
                <div style={{ fontSize: '13px', color: 'var(--muted)' }}>
                  Version <code>{selectedVideo.id}</code> · {selectedVideo.width}×{selectedVideo.height} @{' '}
                  {selectedVideo.fps}fps
                </div>
              </div>
              {stateMeta && (
                <span
                  style={{
                    padding: '4px 12px',
                    borderRadius: '999px',
                    fontSize: '12px',
                    fontWeight: 600,
                    color: stateMeta.color,
                    background: stateMeta.bg,
                    border: `1px solid ${stateMeta.color}40`,
                  }}
                >
                  {stateMeta.label}
                </span>
              )}
            </div>

            {/* Vertical 9:16 Cinema Player Frame */}
            <div
              style={{
                background: '#0A0A0B',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius)',
                aspectRatio: '9 / 16',
                maxHeight: '540px',
                margin: '0 auto 20px',
                display: 'grid',
                placeItems: 'center',
                overflow: 'hidden',
              }}
            >
              {!isPlayable ? (
                <div style={{ padding: '24px', textAlign: 'center', color: 'var(--muted)', fontSize: '14px' }}>
                  {selectedVideo.state === 'failed'
                    ? 'This render attempt failed. Select a previous ready version or re-render from Storyboard.'
                    : 'Render is in progress. Refresh to check completion.'}
                </div>
              ) : previewLoading ? (
                <div style={{ color: 'var(--muted)', fontSize: '14px' }}>Authorizing media stream…</div>
              ) : previewError ? (
                <div style={{ padding: '24px', textAlign: 'center' }}>
                  <p style={{ margin: '0 0 12px', color: '#E06C75', fontSize: '14px' }}>{previewError}</p>
                  <button
                    type="button"
                    className="button button--secondary"
                    onClick={() => refreshPreview(selectedVideo)}
                  >
                    Refresh Playback Grant
                  </button>
                </div>
              ) : previewUrl ? (
                <video
                  key={previewUrl}
                  src={previewUrl}
                  controls
                  playsInline
                  preload="metadata"
                  style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#000' }}
                />
              ) : (
                <div style={{ color: 'var(--muted)', fontSize: '14px' }}>No preview stream available.</div>
              )}
            </div>

            {previewExpiresAt && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: '12px',
                  color: 'var(--muted)',
                  marginBottom: '16px',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  Signed playback expires at {new Date(previewExpiresAt).toLocaleTimeString()}
                </span>
                <button
                  type="button"
                  className="button button--secondary"
                  style={{ fontSize: '12px', minHeight: '30px', padding: '4px 10px' }}
                  onClick={() => refreshPreview(selectedVideo)}
                >
                  Refresh stream
                </button>
              </div>
            )}

            {statusMessage && (
              <div
                role="status"
                style={{
                  marginBottom: '16px',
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
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                  flexWrap: 'wrap',
                }}
              >
                <span>{statusMessage.text}</span>
                {statusMessage.needsStoryboard && (
                  <Link
                    href={`/projects/${projectId}/storyboard`}
                    className="button button--secondary"
                    style={{ fontSize: '12px', minHeight: '30px', padding: '4px 10px' }}
                  >
                    Revise in Storyboard
                  </Link>
                )}
              </div>
            )}

            {/* Primary Actions */}
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button button--secondary"
                disabled={!isPlayable || actionBusy !== null}
                onClick={handleDownload}
              >
                {actionBusy === 'download' ? 'Preparing download…' : 'Download MP4'}
              </button>

              <button
                type="button"
                className="button button--secondary"
                disabled={!selectedVideo || actionBusy !== null}
                onClick={handleRegenerate}
              >
                {actionBusy === 'regenerate' ? 'Queueing…' : 'Regenerate'}
              </button>

              {selectedVideo.state === 'ready_for_review' && (
                <button
                  type="button"
                  className="button"
                  disabled={!selectedVideo.outputHash || actionBusy !== null}
                  onClick={handleApprove}
                >
                  {actionBusy === 'approve' ? 'Approving…' : 'Approve Exact Version'}
                </button>
              )}

              {selectedVideo.state === 'approved' && (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '8px 14px',
                    borderRadius: 'var(--radius)',
                    background: 'rgba(88,196,139,0.12)',
                    color: '#58C48B',
                    fontSize: '13px',
                    fontWeight: 600,
                  }}
                >
                  ✓ Approved ({selectedVideo.approvalId})
                </span>
              )}
            </div>
          </>
        )}
      </section>

      {/* Right: Version Selector & QA Details */}
      <aside style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <section
          aria-label="Video versions"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius)',
            padding: '20px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>
              Versions ({videos.length})
            </h2>
            <button
              type="button"
              className="button button--secondary"
              style={{ fontSize: '12px', minHeight: '30px', padding: '4px 10px' }}
              onClick={loadVideos}
            >
              Refresh
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {videos.map((v, idx) => {
              const isSelected = v.id === selectedVideo?.id;
              const badge = STATE_LABELS[v.state];
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setSelectedId(v.id)}
                  style={{
                    textAlign: 'left',
                    padding: '12px',
                    borderRadius: 'var(--radius)',
                    background: isSelected ? 'rgba(229,140,51,0.12)' : 'var(--canvas)',
                    border: isSelected ? '1px solid var(--accent)' : '1px solid var(--border)',
                    cursor: 'pointer',
                    color: 'var(--text)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                    <span style={{ fontSize: '13px', fontWeight: 600 }}>
                      v{videos.length - idx} · {v.id.slice(0, 12)}
                    </span>
                    <span style={{ fontSize: '11px', fontWeight: 600, color: badge.color }}>
                      {badge.label}
                    </span>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                    {new Date(v.createdAt).toLocaleString()} · {v.voice.label}
                    {v.durationSeconds ? ` · ${v.durationSeconds}s` : ''}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {selectedVideo && (
          <section
            aria-label="Quality and provenance checks"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              padding: '20px',
              fontSize: '13px',
            }}
          >
            <h2 style={{ margin: '0 0 12px', fontSize: '16px', color: 'var(--text)' }}>
              Quality &amp; Hashes
            </h2>
            <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 12px' }}>
              <dt style={{ color: 'var(--muted)' }}>Voice</dt>
              <dd style={{ margin: 0, color: 'var(--text)' }}>
                {selectedVideo.voice.label} ({selectedVideo.voice.accent})
              </dd>
              <dt style={{ color: 'var(--muted)' }}>Spec hash</dt>
              <dd style={{ margin: 0, color: 'var(--text)' }}>
                <code>{selectedVideo.renderSpecHash.slice(0, 16)}…</code>
              </dd>
              <dt style={{ color: 'var(--muted)' }}>Output hash</dt>
              <dd style={{ margin: 0, color: 'var(--text)' }}>
                <code>{selectedVideo.outputHash ? `${selectedVideo.outputHash.slice(0, 16)}…` : '—'}</code>
              </dd>
              <dt style={{ color: 'var(--muted)' }}>QA status</dt>
              <dd style={{ margin: 0, color: selectedVideo.qa?.passed ? '#58C48B' : 'var(--muted)' }}>
                {selectedVideo.qa ? (selectedVideo.qa.passed ? 'Passed' : 'Failed') : 'Pending'}
              </dd>
            </dl>
          </section>
        )}

        {isPlayable && (
          <section
            aria-label="Caption formatting editor"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              padding: '20px',
              fontSize: '13px',
            }}
          >
            <h2 style={{ margin: '0 0 8px', fontSize: '16px', color: 'var(--text)' }}>
              Caption Formatting
            </h2>
            <p style={{ margin: '0 0 12px', fontSize: '12px', color: 'var(--muted)' }}>
              Adjust punctuation or casing without altering spoken narration. Spoken changes require returning to Storyboard.
            </p>
            {captionsLoading ? (
              <div style={{ color: 'var(--muted)' }}>Loading captions…</div>
            ) : captionScenes.length === 0 ? (
              <div style={{ color: 'var(--muted)' }}>No caption spans available.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {captionScenes.map((scene) =>
                  scene.captions.map((cap) => (
                    <label key={cap.id} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <span style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {scene.sceneId} [{cap.sourceStart}..{cap.sourceEnd})
                      </span>
                      <input
                        type="text"
                        value={captionEdits[cap.id] ?? cap.text}
                        onChange={(e) =>
                          setCaptionEdits((prev) => ({ ...prev, [cap.id]: e.target.value }))
                        }
                        maxLength={200}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 'var(--radius)',
                          border: '1px solid var(--border)',
                          background: 'var(--canvas)',
                          color: 'var(--text)',
                          fontSize: '13px',
                        }}
                      />
                    </label>
                  ))
                )}
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={actionBusy !== null}
                  onClick={handleSaveCaptions}
                  style={{ marginTop: '4px' }}
                >
                  {actionBusy === 'captions' ? 'Queueing rerender…' : 'Apply Caption Edits'}
                </button>
              </div>
            )}
          </section>
        )}
      </aside>
    </div>
  );
}
