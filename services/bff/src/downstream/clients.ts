import { Logger } from '@nestjs/common';
import { INTERNAL_TOKEN_HEADER } from '@streampilot/auth';
import { createHttpClient, type HttpClient, type HttpClientEvent } from '@streampilot/resilience';
import {
  type AiSearchResult,
  type AiSimilarResult,
  type CatalogCollection,
  type CatalogSearchResult,
  type CatalogTitle,
  type CatalogTitlePage,
  type DeviceType,
  type EntitlementCheck,
  type EntitlementDevice,
  type EntitlementProfile,
  type PlaybackHeartbeat,
  type PlaybackProgress,
  type PlaybackSession,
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

  constructor(urls: { catalog: string; entitlement: string; playback: string; ai: string }) {
    this.catalog = clientFor('catalog', urls.catalog, this.logger);
    this.entitlement = clientFor('entitlement', urls.entitlement, this.logger);
    this.playback = clientFor('playback', urls.playback, this.logger);
    // A search may include a small-model call to explain the results: allow it more time,
    // and retry once only (callers fall back to keyword search instead of waiting).
    this.ai = clientFor('ai', urls.ai, this.logger, { timeoutMs: 5_000, retries: 1 });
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

  shutdown(): void {
    this.ai.shutdown();
    this.catalog.shutdown();
    this.entitlement.shutdown();
    this.playback.shutdown();
  }
}
