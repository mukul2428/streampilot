import { INTERNAL_TOKEN_HEADER, signInternalToken, type Principal } from '@streampilot/auth/core';

/**
 * A small REST client for the services the MCP tools read from. The MCP server
 * never touches a database: every call goes through the catalog, AI or workflow service,
 * signed with an internal token for the calling user, so those services apply
 * their usual role checks (a viewer cannot read analytics, wherever they ask from).
 */

/** A downstream call failed. `code` is the service's own error code where it sent one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiOptions {
  catalogUrl: string;
  aiUrl: string;
  workflowUrl: string;
  internalTokenSecret: string;
  timeoutMs: number;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

export interface CastMember {
  name: string;
  role: string;
}

/** The catalog's title, as its REST API returns it. */
export interface Title {
  id: string;
  slug: string;
  type: 'MOVIE' | 'SERIES' | 'EPISODE';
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
  cast: CastMember[];
  status: string;
  publishedAt: string | null;
}

export interface SearchHit {
  titleId: string;
  score: number;
  matchedBy: string[];
  why: string;
}

export interface GuidelineDoc {
  name: string;
  title: string;
  text: string;
}

/** An open content review: a title the AI enriched and moderated, waiting for an editor. */
export interface ReviewSummary {
  taskKey: string;
  titleId: string;
  titleName: string;
  createdAt: string;
  revision: number;
  moderationResult: string | null;
  flagCount: number;
  highestSeverity: string | null;
}

/** Analytics come back as the catalog sends them; the tools pass them through as JSON. */
export type AnalyticsReport = Record<string, unknown>;

type Service = 'catalog' | 'ai' | 'workflow';

interface ErrorBody {
  code?: unknown;
  message?: unknown;
}

const ISSUER = 'streampilot-mcp';

export class StreamPilotApi {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ApiOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  async searchCatalog(as: Principal, query: string, limit: number): Promise<Title[]> {
    const page = await this.request<{ items: Title[] }>('catalog', as, '/titles/search', {
      params: { q: query, limit: String(limit) },
    });
    return page.items;
  }

  getTitle(as: Principal, titleId: string): Promise<Title> {
    return this.request<Title>('catalog', as, `/titles/${encodeURIComponent(titleId)}`);
  }

  async titlesByIds(as: Principal, titleIds: string[]): Promise<Title[]> {
    if (titleIds.length === 0) return [];
    const page = await this.request<{ items: Title[] }>('catalog', as, '/titles', {
      params: { ids: titleIds.join(',') },
    });
    return page.items;
  }

  async semanticSearch(as: Principal, query: string, limit: number): Promise<SearchHit[]> {
    const response = await this.request<{ items: SearchHit[] }>('ai', as, '/search/semantic', {
      method: 'POST',
      body: { query, limit },
    });
    return response.items;
  }

  titleAnalytics(as: Principal, titleId: string, days: number): Promise<AnalyticsReport> {
    return this.request<AnalyticsReport>(
      'catalog',
      as,
      `/analytics/titles/${encodeURIComponent(titleId)}`,
      { params: { days: String(days) } },
    );
  }

  topPlaybackErrors(as: Principal, days: number, limit: number): Promise<AnalyticsReport> {
    return this.request<AnalyticsReport>('catalog', as, '/analytics/top-errors', {
      params: { days: String(days), limit: String(limit) },
    });
  }

  /** Open reviews from the workflow service (Camunda user tasks), oldest first. */
  reviewQueue(as: Principal): Promise<ReviewSummary[]> {
    return this.request<ReviewSummary[]>('workflow', as, '/reviews');
  }

  async guidelines(as: Principal): Promise<GuidelineDoc[]> {
    const response = await this.request<{ items: GuidelineDoc[] }>('ai', as, '/guidelines');
    return response.items;
  }

  guideline(as: Principal, name: string): Promise<GuidelineDoc> {
    return this.request<GuidelineDoc>('ai', as, `/guidelines/${encodeURIComponent(name)}`);
  }

  private async request<T>(
    service: Service,
    as: Principal,
    path: string,
    init: { method?: 'GET' | 'POST'; params?: Record<string, string>; body?: unknown } = {},
  ): Promise<T> {
    const base = {
      catalog: this.options.catalogUrl,
      ai: this.options.aiUrl,
      workflow: this.options.workflowUrl,
    }[service];
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(init.params ?? {})) {
      url.searchParams.set(key, value);
    }

    const token = await signInternalToken(as, {
      secret: this.options.internalTokenSecret,
      issuer: ISSUER,
    });
    const headers: Record<string, string> = {
      accept: 'application/json',
      [INTERNAL_TOKEN_HEADER]: token,
    };
    if (init.body !== undefined) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch {
      // Network error or timeout. The cause stays out of the message: it can name hosts.
      throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', `The ${service} service is unavailable`);
    }

    if (!response.ok) {
      throw await toApiError(service, response);
    }
    return (await response.json()) as T;
  }
}

async function toApiError(service: Service, response: Response): Promise<ApiError> {
  if (response.status >= 500) {
    return new ApiError(503, 'DEPENDENCY_UNAVAILABLE', `The ${service} service is unavailable`);
  }
  let body: ErrorBody = {};
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    // Not JSON: fall back to the status alone.
  }
  const code = typeof body.code === 'string' ? body.code : `HTTP_${response.status}`;
  const message =
    typeof body.message === 'string' ? body.message : `The ${service} service refused the request`;
  return new ApiError(response.status, code, message);
}
