import { INTERNAL_TOKEN_HEADER } from '@streampilot/auth';
import { createHttpClient, type HttpClient, type HttpClientEvent } from '@streampilot/resilience';
import { Logger } from '@nestjs/common';

/** The fields playback needs from the catalog's TitleDto. */
export interface CatalogTitle {
  id: string;
  slug: string;
  type: 'MOVIE' | 'SERIES' | 'EPISODE';
  parentId: string | null;
  name: string;
  durationSec: number | null;
  mediaKey: string | null;
  status: string;
}

export interface EntitlementSession {
  sessionId: string;
  titleId: string;
  deviceId: string;
  startedAt: string;
  expiresAt: string;
  heartbeatIntervalSec: number;
}

function onClientEvent(logger: Logger) {
  return (event: HttpClientEvent) => {
    if (event.type === 'breaker') {
      logger.warn({ client: event.client, state: event.state }, 'Circuit breaker changed state');
    } else {
      logger.warn(
        { client: event.client, retry: event.retry, delayMs: event.delayMs },
        'Retrying request',
      );
    }
  };
}

/**
 * Calls to the catalog and entitlement services. Each call forwards the caller's
 * internal token, so downstream services see the same user and apply their own
 * access rules (a viewer cannot start playback of an unpublished title).
 */
export class DownstreamClients {
  private readonly logger = new Logger(DownstreamClients.name);
  readonly catalog: HttpClient;
  readonly entitlement: HttpClient;

  constructor(urls: { catalog: string; entitlement: string }) {
    this.catalog = createHttpClient({
      name: 'catalog',
      baseUrl: urls.catalog,
      timeoutMs: 1_500,
      onEvent: onClientEvent(this.logger),
    });
    this.entitlement = createHttpClient({
      name: 'entitlement',
      baseUrl: urls.entitlement,
      timeoutMs: 1_500,
      onEvent: onClientEvent(this.logger),
    });
  }

  getTitle(titleId: string, token: string): Promise<CatalogTitle> {
    return this.catalog.get<CatalogTitle>(`/titles/${encodeURIComponent(titleId)}`, {
      headers: auth(token),
    });
  }

  /** Not retried: acquiring a slot is not idempotent. */
  acquire(
    userId: string,
    body: { titleId: string; deviceId: string; parentTitleId?: string },
    token: string,
  ): Promise<EntitlementSession> {
    return this.entitlement.post<EntitlementSession>(
      `/users/${encodeURIComponent(userId)}/sessions`,
      body,
      {
        headers: auth(token),
      },
    );
  }

  heartbeat(userId: string, sessionId: string, token: string): Promise<EntitlementSession> {
    // Extending a TTL is safe to repeat, so allow retries.
    return this.entitlement.post<EntitlementSession>(
      `/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      undefined,
      { headers: auth(token), idempotent: true },
    );
  }

  async release(userId: string, sessionId: string, token: string): Promise<void> {
    // 204 No Content: nothing to read.
    await this.entitlement.delete<unknown>(
      `/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}`,
      { headers: auth(token) },
    );
  }

  shutdown(): void {
    this.catalog.shutdown();
    this.entitlement.shutdown();
  }
}

const auth = (token: string) => ({ [INTERNAL_TOKEN_HEADER]: token });
