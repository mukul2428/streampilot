import { Logger } from '@nestjs/common';
import { INTERNAL_TOKEN_HEADER } from '@streampilot/auth';
import { createHttpClient, type HttpClient, type HttpClientEvent } from '@streampilot/resilience';
import {
  type AiCopilotAnswer,
  type AiEnrichResult,
  type AiModerationResult,
  type AiSearchResult,
  type AiThread,
  type AiThreadMessages,
  type AiUsage,
  type AiSimilarResult,
  type CatalogCollection,
  type CatalogSearchResult,
  type CatalogTitle,
  type CatalogTitleAnalytics,
  type CatalogTitlePage,
  type CatalogTopErrors,
  type DeviceType,
  type EntitlementCheck,
  type EntitlementDevice,
  type EntitlementProfile,
  type PlaybackHeartbeat,
  type PlaybackProgress,
  type PlaybackSession,
  type WorkflowReview,
  type WorkflowReviewSummary,
  type WorkflowUploadTicket,
} from './types';

const auth = (token: string) => ({ headers: { [INTERNAL_TOKEN_HEADER]: token } });
const enc = encodeURIComponent;

function clientFor(
  name: string,
  baseUrl: string,
  logger: Logger,
  limits: { timeoutMs: number; retries: number } = { timeoutMs: 2_000, retries: 2 },
): HttpClient {
  return createHttpClient({
    name,
    baseUrl,
    // The BFF answers users: fail fast and let the breaker protect a sick dependency.
    timeoutMs: limits.timeoutMs,
    retry: { retries: limits.retries, maxDelayMs: 500 },
    onEvent: (event: HttpClientEvent) => {
      if (event.type === 'breaker') {
        logger.warn({ client: event.client, state: event.state }, 'Circuit breaker changed state');
      } else {
        logger.warn({ client: event.client, retry: event.retry }, 'Retrying request');
      }
    },
  });
}

/**
 * Typed calls to the domain services. Every call carries the user's short-lived
 * internal token; each service applies its own access rules to that user.
 */
export class Downstream {
  private readonly logger = new Logger(Downstream.name);
  private readonly catalog: HttpClient;
  private readonly entitlement: HttpClient;
  private readonly playback: HttpClient;
  private readonly ai: HttpClient;
  private readonly aiAgents: HttpClient;
  private readonly workflow: HttpClient;

  constructor(urls: {
    catalog: string;
    entitlement: string;
    playback: string;
    ai: string;
    workflow: string;
  }) {
    this.catalog = clientFor('catalog', urls.catalog, this.logger);
    this.entitlement = clientFor('entitlement', urls.entitlement, this.logger);
    this.playback = clientFor('playback', urls.playback, this.logger);
    // A search may include a small-model call to explain the results: allow it more time,
    // and retry once only (callers fall back to keyword search instead of waiting).
    this.ai = clientFor('ai', urls.ai, this.logger, { timeoutMs: 5_000, retries: 1 });
    // Agent runs (copilot, enrichment, moderation) make several model calls: a local model
    // may need a minute. They are not idempotent, so never retried.
    this.aiAgents = clientFor('ai-agents', urls.ai, this.logger, {
      timeoutMs: 180_000,
      retries: 0,
    });
    // Review queue reads join Camunda tasks with the catalog: a little slower than a lookup.
    this.workflow = clientFor('workflow', urls.workflow, this.logger, {
      timeoutMs: 5_000,
      retries: 1,
    });
  }

  // ---- catalog -------------------------------------------------------------

  titlesByIds(ids: readonly string[], token: string): Promise<CatalogTitlePage> {
    return this.catalog.get(`/titles`, {
      query: { ids: ids.join(','), limit: ids.length },
      ...auth(token),
    });
  }

  titleBySlug(slug: string, token: string): Promise<CatalogTitle> {
    return this.catalog.get(`/titles/by-slug/${enc(slug)}`, auth(token));
  }

  seasons(seriesId: string, token: string): Promise<number[]> {
    return this.catalog.get(`/titles/${enc(seriesId)}/seasons`, auth(token));
  }

  episodes(seriesId: string, season: number | undefined, token: string): Promise<CatalogTitle[]> {
    return this.catalog.get(`/titles/${enc(seriesId)}/episodes`, {
      query: { season },
      ...auth(token),
    });
  }

  search(q: string, limit: number, token: string): Promise<CatalogSearchResult> {
    return this.catalog.get(`/titles/search`, { query: { q, limit }, ...auth(token) });
  }

  collections(device: DeviceType, token: string): Promise<CatalogCollection[]> {
    return this.catalog.get(`/collections`, { query: { device }, ...auth(token) });
  }

  titleAnalytics(titleId: string, days: number, token: string): Promise<CatalogTitleAnalytics> {
    return this.catalog.get(`/analytics/titles/${enc(titleId)}`, {
      query: { days },
      ...auth(token),
    });
  }

  topErrors(days: number, limit: number, token: string): Promise<CatalogTopErrors> {
    return this.catalog.get(`/analytics/top-errors`, { query: { days, limit }, ...auth(token) });
  }

  // ---- entitlement ---------------------------------------------------------

  profile(userId: string, token: string): Promise<EntitlementProfile> {
    return this.entitlement.get(`/users/${enc(userId)}/profile`, auth(token));
  }

  /** A read despite being POST: safe to retry. */
  check(userId: string, titleIds: readonly string[], token: string): Promise<EntitlementCheck> {
    return this.entitlement.post(
      `/check`,
      { userId, titleIds },
      { ...auth(token), idempotent: true },
    );
  }

  devices(userId: string, token: string): Promise<EntitlementDevice[]> {
    return this.entitlement.get(`/users/${enc(userId)}/devices`, auth(token));
  }

  /** PUT is idempotent: registering the same device twice is safe. */
  registerDevice(
    userId: string,
    device: { deviceId: string; deviceType: DeviceType; name: string },
    token: string,
  ): Promise<EntitlementDevice> {
    return this.entitlement.put(
      `/users/${enc(userId)}/devices/${enc(device.deviceId)}`,
      { deviceType: device.deviceType, name: device.name },
      auth(token),
    );
  }

  async removeDevice(userId: string, deviceId: string, token: string): Promise<void> {
    await this.entitlement.delete<unknown>(
      `/users/${enc(userId)}/devices/${enc(deviceId)}`,
      auth(token),
    );
  }

  // ---- playback ------------------------------------------------------------

  startPlayback(
    body: { titleId: string; deviceId: string },
    token: string,
  ): Promise<PlaybackSession> {
    return this.playback.post(`/sessions`, body, auth(token));
  }

  heartbeat(
    sessionId: string,
    body: { titleId: string; positionSec: number; durationSec?: number },
    token: string,
  ): Promise<PlaybackHeartbeat> {
    return this.playback.post(`/sessions/${enc(sessionId)}/heartbeat`, body, {
      ...auth(token),
      idempotent: true,
    });
  }

  async playbackEvent(
    sessionId: string,
    body: Record<string, unknown>,
    token: string,
  ): Promise<void> {
    await this.playback.post<unknown>(`/sessions/${enc(sessionId)}/events`, body, auth(token));
  }

  async stopPlayback(
    sessionId: string,
    query: { titleId?: string; positionSec?: number; durationSec?: number },
    token: string,
  ): Promise<void> {
    await this.playback.delete<unknown>(`/sessions/${enc(sessionId)}`, { query, ...auth(token) });
  }

  progress(userId: string, limit: number, token: string): Promise<PlaybackProgress[]> {
    return this.playback.get(`/users/${enc(userId)}/progress`, {
      query: { limit },
      ...auth(token),
    });
  }

  // ---- ai ------------------------------------------------------------------

  /** A read despite being POST: safe to retry. */
  semanticSearch(query: string, limit: number, token: string): Promise<AiSearchResult> {
    return this.ai.post(`/search/semantic`, { query, limit }, { ...auth(token), idempotent: true });
  }

  similar(titleId: string, limit: number, token: string): Promise<AiSimilarResult> {
    return this.ai.get(`/titles/${enc(titleId)}/similar`, { query: { limit }, ...auth(token) });
  }

  aiUsage(days: number, token: string): Promise<AiUsage> {
    return this.ai.get(`/usage`, { query: { days }, ...auth(token) });
  }

  askCopilot(
    body: { message: string; threadId?: string },
    token: string,
  ): Promise<AiCopilotAnswer> {
    return this.aiAgents.post(`/copilot/chat`, { ...body, stream: false }, auth(token));
  }

  confirmCopilot(threadId: string, approved: boolean, token: string): Promise<AiCopilotAnswer> {
    return this.aiAgents.post(
      `/copilot/threads/${enc(threadId)}/confirm`,
      { approved, stream: false },
      auth(token),
    );
  }

  copilotThreads(token: string): Promise<{ items: AiThread[] }> {
    return this.ai.get(`/copilot/threads`, auth(token));
  }

  copilotMessages(threadId: string, token: string): Promise<AiThreadMessages> {
    return this.ai.get(`/copilot/threads/${enc(threadId)}/messages`, auth(token));
  }

  enrichTitle(titleId: string, token: string): Promise<AiEnrichResult> {
    return this.aiAgents.post(`/enrich/${enc(titleId)}`, {}, auth(token));
  }

  moderateTitle(titleId: string, token: string): Promise<AiModerationResult> {
    return this.aiAgents.post(`/moderate/${enc(titleId)}`, {}, auth(token));
  }

  /** Titles in one status (editors only), for the upload pipeline view. */
  titlesByStatus(status: string, limit: number, token: string): Promise<CatalogTitlePage> {
    return this.catalog.get(`/titles`, { query: { status, limit }, ...auth(token) });
  }

  // ---- workflow ------------------------------------------------------------

  /** Not retried: it creates a draft title. */
  startUpload(body: Record<string, unknown>, token: string): Promise<WorkflowUploadTicket> {
    return this.workflow.post(`/uploads`, body, auth(token));
  }

  reviews(token: string): Promise<WorkflowReviewSummary[]> {
    return this.workflow.get(`/reviews`, auth(token));
  }

  review(taskKey: string, token: string): Promise<WorkflowReview> {
    return this.workflow.get(`/reviews/${enc(taskKey)}`, auth(token));
  }

  decideReview(
    taskKey: string,
    body: Record<string, unknown>,
    token: string,
  ): Promise<{ taskKey: string; decision: string }> {
    return this.workflow.post(`/reviews/${enc(taskKey)}/decision`, body, auth(token));
  }

  shutdown(): void {
    this.workflow.shutdown();
    this.aiAgents.shutdown();
    this.ai.shutdown();
    this.catalog.shutdown();
    this.entitlement.shutdown();
    this.playback.shutdown();
  }
}
