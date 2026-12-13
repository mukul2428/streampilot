/**
 * Shapes of the domain services' REST responses, as the BFF consumes them.
 * Each service publishes the full contract as OpenAPI at /docs.
 */

export type TitleType = 'MOVIE' | 'SERIES' | 'EPISODE';
export type DeviceType = 'WEB' | 'MOBILE' | 'SMART_TV' | 'STB';
export type Plan = 'FREE' | 'BASIC' | 'PREMIUM';
export type EntitlementReason =
  'SUBSCRIPTION' | 'GRANT' | 'UPGRADE_REQUIRED' | 'DEVICE_NOT_REGISTERED';

export interface CatalogTitle {
  id: string;
  slug: string;
  type: TitleType;
  parentId: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  name: string;
  synopsis: string;
  shortSynopsis: string;
  releaseYear: number | null;
  durationSec: number | null;
  maturityRating: string;
  languages: string[];
  genres: string[];
  moods: string[];
  tags: string[];
  cast: { name: string; role: string }[];
  posterUrl: string | null;
  backdropUrl: string | null;
  status: string;
  publishedAt: string | null;
}

export interface CatalogTitlePage {
  items: CatalogTitle[];
  nextCursor: string | null;
}

export interface CatalogSearchResult {
  items: CatalogTitle[];
  total: number;
}

export interface CatalogCollection {
  id: string;
  slug: string;
  name: string;
  sortOrder: number;
  titleIds: string[];
  deviceTargets: DeviceType[];
}

export interface EntitlementProfile {
  userId: string;
  plan: Plan;
  country: string;
  maxStreams: number;
  maxDevices: number;
  deviceCount: number;
}

export interface EntitlementCheck {
  plan: Plan;
  results: { titleId: string; entitled: boolean; reason: EntitlementReason }[];
}

export interface EntitlementDevice {
  deviceId: string;
  deviceType: DeviceType;
  name: string;
  registeredAt: string;
  lastSeen: string;
}

export interface PlaybackSession {
  sessionId: string;
  titleId: string;
  manifestUrl: string;
  heartbeatIntervalSec: number;
  expiresAt: string;
  resumePositionSec: number;
}

export interface PlaybackHeartbeat {
  expiresAt: string;
  heartbeatIntervalSec: number;
}

export type MatchSource = 'TITLE' | 'VECTOR' | 'KEYWORD';

export interface AiSearchResult {
  items: { titleId: string; score: number; matchedBy: MatchSource[]; why: string }[];
  model: string;
}

export interface AiSimilarResult {
  items: { titleId: string; score: number }[];
}

export interface PlaybackProgress {
  titleId: string;
  positionSec: number;
  durationSec?: number;
  completed: boolean;
  updatedAt: string;
}

// ---- Phase 3: analytics (catalog) and AI operations (ai service) ---------------

export interface CatalogTitleAnalytics {
  titleId: string;
  name: string;
  days: number;
  from: string;
  to: string;
  totals: {
    starts: number;
    completes: number;
    errors: number;
    completionRate: number;
    errorRate: number;
    avgStartupMs: number;
    rebufferRatio: number;
  };
  daily: {
    date: string;
    starts: number;
    completes: number;
    errors: number;
    avgBitrateKbps: number;
    avgStartupMs: number;
    rebufferRatio: number;
  }[];
  errorsByCode: { code: string; count: number }[];
}

export interface CatalogTopErrors {
  days: number;
  from: string;
  to: string;
  totalStarts: number;
  totalErrors: number;
  items: {
    code: string;
    count: number;
    previousCount: number;
    titles: { titleId: string; name: string; count: number }[];
  }[];
}

export interface AiUsage {
  days: number;
  totalCostUsd: number;
  totalSavedUsd: number;
  cacheHitRate: number;
  rows: {
    agent: string;
    operation: string;
    provider: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    cacheHits: number;
    savedUsd: number;
    avgLatencyMs: number;
  }[];
  guardrails: { stage: string; rule: string; action: string; events: number }[];
}

export interface AiCitation {
  kind: 'title' | 'guideline';
  id: string;
  label: string;
}

export interface AiToolCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface AiPendingAction {
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface AiCopilotAnswer {
  threadId: string;
  agent: string | null;
  answer: string | null;
  blocked: boolean;
  citations: AiCitation[];
  toolCalls: AiToolCall[];
  pendingActions: AiPendingAction[];
}

export interface AiThread {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiThreadMessages {
  items: {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    toolCalls: AiToolCall[];
    citations: AiCitation[];
    createdAt: string;
  }[];
  pendingActions: AiPendingAction[];
}

export interface AiEnrichResult {
  id: string;
  titleId: string;
  proposal: {
    synopsis: string;
    shortSynopsis: string;
    genres: string[];
    moods: string[];
    tags: string[];
    maturityRating: string;
    ratingRule: string;
    note: string;
  };
  checks: Record<string, unknown>;
  citations: string[];
}

export interface AiModerationResult {
  id: string;
  titleId: string;
  verdict: 'PASS' | 'REVIEW' | 'BLOCK';
  issues: {
    source: 'rules' | 'model';
    rule: string;
    severity: 'REVIEW' | 'BLOCK';
    message: string;
    citation: string | null;
  }[];
  modelChecked: boolean;
}

// ---- workflow ------------------------------------------------------------------

export interface WorkflowUploadTicket {
  titleId: string;
  slug: string;
  objectKey: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}

export interface WorkflowReviewSummary {
  taskKey: string;
  titleId: string;
  titleName: string;
  createdAt: string;
  revision: number;
  moderationResult: string | null;
  flagCount: number;
  highestSeverity: string | null;
}

export interface WorkflowMetadata {
  synopsis: string;
  shortSynopsis: string;
  genres: string[];
  moods: string[];
  tags: string[];
  maturityRating: string;
}

export interface WorkflowReview {
  taskKey: string;
  processInstanceKey: string;
  titleId: string;
  createdAt: string;
  revision: number;
  maxRevisions: number;
  current: WorkflowMetadata & {
    name: string;
    slug: string;
    type: string;
    status: string;
    releaseYear: number | null;
    languages: string[];
  };
  proposal: WorkflowMetadata | null;
  model: string | null;
  promptVersion: string | null;
  confidence: number | null;
  moderationResult: string | null;
  flags: { code: string; severity: string; message: string; field?: string }[];
  previousNotes: string | null;
}
