export const COLLECTIONS = {
  INTERNAL_ACCESS: 'internalAccess',
  PREFERENCES: 'preferences',
  PROJECTS: 'projects',
  DRAFTS: 'drafts',
  CONVERSATIONS: 'conversations',
  MESSAGES: 'messages',
  STORYBOARDS: 'storyboards',
  APPROVALS: 'approvals',
  VIDEOS: 'videos',
  JOBS: 'jobs',
  JOB_STAGES: 'jobStages',
  STAGE_ATTEMPTS: 'stageAttempts',
  RENDER_JOBS: 'renderJobs',
  RENDER_ATTEMPTS: 'renderAttempts',
  ASSETS: 'assets',
  MEDIA_GRANTS: 'mediaGrants',
  VOICE_SAMPLES: 'voiceSamples',
  COMMANDS: 'commands',
  OUTBOX: 'outbox',
  RESOURCE_SLOTS: 'resourceSlots',
  RATE_LIMIT_BUCKETS: 'rateLimitBuckets',
  SERVICE_NONCES: 'serviceNonces',
  SCHEMA_MIGRATIONS: 'schemaMigrations',
  DIAGNOSTIC_EVENTS: 'diagnosticEvents',
  INSTAGRAM_CONNECTIONS: 'instagramConnections',
  OAUTH_STATES: 'oauthStates',
  PUBLISH_INTENTS: 'publishIntents',
  PUBLISH_PAYLOADS: 'publishPayloads',
  PUBLISH_ATTEMPTS: 'publishAttempts',
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

export interface BaseDocument {
  _id: string;
  schemaVersion: 1;
  createdAt: Date;
  updatedAt: Date;
}

export interface OwnedDocument extends BaseDocument {
  ownerId: string;
}

export interface ProjectOwnedDocument extends OwnedDocument {
  projectId: string;
}

export interface InternalAccessDocument extends BaseDocument {
  normalizedEmail: string;
  enabled: boolean;
  provisionedUserId?: string;
  provisioningState: 'pending' | 'active' | 'disabled';
  operatorRef: string;
}

export interface PreferencesDocument extends OwnedDocument {
  revision: number;
  timezone: string;
  defaultVoicePreset: string;
}

export interface ProjectFlags {
  drafts: boolean;
  ready: boolean;
  scheduled: boolean;
  published: boolean;
  needsAttention: boolean;
}

export interface ProjectDocument extends OwnedDocument {
  title: string;
  revision: number;
  draftRevision: number;
  conversationId: string;
  currentStoryboardId?: string;
  latestReadyVideoId?: string;
  selectedVideoId?: string;
  activeJobId?: string;
  deletedAt: Date | null;
  flags: ProjectFlags;
  contentRevision: number;
}

export interface DraftDocument extends ProjectOwnedDocument {
  revision: number;
  topic: string;
  audience: string;
  notes: string;
  voicePreset: string;
  editablePlan: Record<string, unknown> | null;
  sourceStoryboardId?: string;
  planStale: boolean;
  contentHash: string;
  canonicalizationVersion: 1;
  validationIssues: Array<{ path: string; message: string }>;
}

export interface ConversationDocument extends ProjectOwnedDocument {
  kind: 'project';
  nextSequence: number;
}

export interface MessageDocument extends ProjectOwnedDocument {
  conversationId: string;
  sequence: number;
  operationId?: string;
  role: 'user' | 'assistant';
  text: string;
  sourceStoryboardId?: string;
  sourceVideoId?: string;
  messageKey: string;
}

export interface SchemaMigrationDocument extends BaseDocument {
  migrationName: string;
  checksum: string;
  state: 'running' | 'completed' | 'failed';
  checkpoint?: Record<string, unknown>;
  lease?: {
    holder: string;
    until: Date;
    fence: number;
  };
  errorCode?: string;
}

export interface CommandDocument extends OwnedDocument {
  projectId?: string;
  scope: string;
  idempotencyKey: string;
  requestHash: string;
  state: 'accepted';
  responseStatus: number;
  responseBody: Record<string, unknown>;
  resourceIds: string[];
}

export type JobState =
  | 'queued'
  | 'running'
  | 'cancel_requested'
  | 'cancelled'
  | 'succeeded'
  | 'needs_input'
  | 'failed';

export type JobStage =
  | 'queued'
  | 'planning'
  | 'speech'
  | 'compile'
  | 'render'
  | 'validate'
  | 'finalize'
  | 'cleanup';

export interface JobDocument extends ProjectOwnedDocument {
  type: string;
  state: JobState;
  stage: JobStage;
  revision: number;
  attempt: number;
  /** True while the job holds the project's active pipeline slot. */
  activeSlot?: true;
  /** Frozen snapshot of job input (storyboardId, hashes, sceneIds, config). */
  inputSnapshot?: Record<string, unknown>;
  inputHash?: string;
  executionAttempt?: number;
  cancellationRequestedAt?: Date;
  deadlineAt?: Date;
  progress: {
    completedScenes: number | null;
    totalScenes: number | null;
    renderPercent: number | null;
  };
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  inputRequest: Record<string, unknown> | null;
  actions: { cancel: boolean; retry: boolean; regenerate: boolean };
  finishedAt: Date | null;
}

export type JobStageFsmState =
  | 'pending'
  | 'leased'
  | 'request_started'
  | 'outcome_unknown'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface JobStageDocument extends ProjectOwnedDocument {
  jobId: string;
  stageKey: string;
  state: JobStageFsmState;
  fingerprint: string;
  currentAttemptId?: string;
  fence: number;
  artifactIds: string[];
  error?: Record<string, unknown>;
}

export interface StageAttemptDocument extends ProjectOwnedDocument {
  jobId: string;
  stageId: string;
  attemptNumber: number;
  fence: number;
  fingerprint: string;
  state: 'started' | 'request_started' | 'succeeded' | 'failed' | 'outcome_unknown' | 'cancelled';
  providerRequestId?: string;
  outputKeys: string[];
  artifactIds: string[];
  startedAt: Date;
  finishedAt?: Date;
  error?: Record<string, unknown>;
}

export interface OutboxDocument extends BaseDocument {
  ownerId?: string;
  projectId?: string;
  eventId: string;
  aggregateId: string;
  eventType: string;
  payloadIds: Record<string, string>;
  state: 'pending' | 'leased' | 'sent' | 'dead';
  attempts: number;
  availableAt: Date;
  lease?: { holder: string; until: Date; fence: number };
  sentAt?: Date;
  lastError?: Record<string, unknown>;
}

export type VideoState = 'building' | 'validating' | 'ready_for_review' | 'approved' | 'failed';

export interface ResolvedVoiceConfig {
  preset: string;
  label: string;
  accent: string;
  testOnly: boolean;
}

export interface VideoQaResult {
  passed: boolean;
  checks: Record<string, boolean>;
}

export interface VideoDocument extends ProjectOwnedDocument {
  storyboardId: string;
  storyApprovalId: string;
  parentVideoId?: string | null;
  renderSpec: Record<string, unknown>;
  renderSpecHash: string;
  state: VideoState;
  timelineAssetId?: string | null;
  outputAssetId?: string | null;
  outputHash?: string | null;
  durationSeconds?: number | null;
  width: 1080;
  height: 1920;
  fps: 30;
  qa?: VideoQaResult | null;
  resolvedVoice: ResolvedVoiceConfig;
  rendererBuildId: string;
  finalApprovalId?: string | null;
}

export type RenderAttemptState =
  | 'allocating'
  | 'running'
  | 'uploading'
  | 'validating'
  | 'succeeded'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'outcome_unknown';

export interface RenderAttemptDocument extends ProjectOwnedDocument {
  jobId: string;
  videoId: string;
  stageId: string;
  fence: number;
  attemptNumber: number;
  sandboxId?: string;
  commandId?: string;
  state: RenderAttemptState;
  rendererBuildId: string;
  deadlineAt: Date;
  resultManifestKey: string;
  slotId: string;
  lastObservedAt?: Date;
  error?: Record<string, unknown>;
}

export type ResourceType = 'render_global' | 'speech_global' | 'owner_stage';
export type ResourceSlotState = 'free' | 'reserved' | 'active' | 'reclaiming';

export interface ResourceSlotDocument extends BaseDocument {
  resource: ResourceType;
  slotNumber: number;
  ownerId?: string;
  attemptId?: string;
  state: ResourceSlotState;
  lease?: { holder: string; until: Date; fence: number };
  deadlineAt?: Date;
  providerResourceId?: string;
}

export interface ApprovalDocument extends ProjectOwnedDocument {
  kind: 'story' | 'video';
  subjectId: string;
  subjectHash: string;
  approvedBy: string;
  approvedAt: Date;
  inheritedFromApprovalId?: string;
  reason: 'explicit' | 'visual_inheritance' | 'voice_change_confirmation';
}

export type AssetKind = 'audio' | 'alignment' | 'timeline' | 'captions' | 'thumbnail' | 'preview' | 'video' | 'qa';
export type AssetState = 'staging' | 'ready' | 'deleting' | 'deleted';

export interface AssetMetadata {
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
}

export interface AssetDocument extends ProjectOwnedDocument {
  kind: AssetKind;
  originVideoId?: string;
  originJobId: string;
  objectKey: string;
  state: AssetState;
  sha256?: string;
  bytes?: number;
  contentType: string;
  producerFingerprint: string;
  metadata?: AssetMetadata;
  readyAt?: Date;
}

export type MediaGrantPurpose = 'preview' | 'download' | 'ingest' | 'render_input' | 'render_output' | 'voice_sample';

export interface MediaGrantDocument extends OwnedDocument {
  projectId?: string;
  assetId: string;
  tokenHash: string;
  purpose: MediaGrantPurpose;
  intentId?: string;
  attemptId?: string;
  expiresAt: Date;
  revokedAt?: Date | null;
}
