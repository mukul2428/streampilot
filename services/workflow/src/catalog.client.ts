import { INTERNAL_TOKEN_HEADER, signInternalToken, type Principal } from '@streampilot/auth';
import { createHttpClient, type HttpClient } from '@streampilot/resilience';

export interface CatalogTitle {
  id: string;
  slug: string;
  type: 'MOVIE' | 'SERIES' | 'EPISODE';
  name: string;
  synopsis: string;
  shortSynopsis: string;
  releaseYear: number | null;
  maturityRating: string;
  languages: string[];
  genres: string[];
  moods: string[];
  tags: string[];
  status: string;
  mediaKey: string | null;
  updatedAt: string;
}

export interface CreateDraft {
  type: 'MOVIE' | 'SERIES';
  name: string;
  synopsis: string;
  shortSynopsis: string;
  maturityRating: string;
  releaseYear?: number;
  durationSec?: number;
  languages?: string[];
  mediaKey?: string;
}

export type TitlePatch = Partial<
  Pick<
    CatalogTitle,
    'synopsis' | 'shortSynopsis' | 'genres' | 'moods' | 'tags' | 'maturityRating' | 'name'
  >
>;

/** What the workflow needs from the catalog. Tests swap in an in-memory fake. */
export interface CatalogPort {
  createDraft(input: CreateDraft, as: Principal): Promise<CatalogTitle>;
  getTitle(id: string, as: Principal): Promise<CatalogTitle>;
  updateTitle(id: string, patch: TitlePatch, as: Principal): Promise<CatalogTitle>;
  setStatus(id: string, status: string, as: Principal): Promise<CatalogTitle>;
}

export const CATALOG = Symbol('CATALOG');

/**
 * Status changes the process makes on its own (enriching, in review, rejected) are made as
 * this service account. Publishing is done as the editor who approved, so the catalog's
 * TitlePublished event names a person.
 */
export const WORKFLOW_PRINCIPAL: Principal = {
  userId: 'service-workflow',
  username: 'workflow',
  roles: ['editor'],
};

/**
 * Calls the catalog with an internal token signed for the given principal: the catalog
 * applies its own rules (only editors write) exactly as for a request from the BFF.
 */
export class HttpCatalogClient implements CatalogPort {
  private readonly http: HttpClient;

  constructor(
    baseUrl: string,
    private readonly secret: string,
  ) {
    this.http = createHttpClient({ name: 'catalog', baseUrl, timeoutMs: 3_000 });
  }

  private async headers(as: Principal): Promise<Record<string, string>> {
    const token = await signInternalToken(as, {
      secret: this.secret,
      issuer: 'streampilot-workflow',
    });
    return { [INTERNAL_TOKEN_HEADER]: token };
  }

  async createDraft(input: CreateDraft, as: Principal): Promise<CatalogTitle> {
    return this.http.post<CatalogTitle>('/titles', input, { headers: await this.headers(as) });
  }

  async getTitle(id: string, as: Principal): Promise<CatalogTitle> {
    return this.http.get<CatalogTitle>(`/titles/${encodeURIComponent(id)}`, {
      headers: await this.headers(as),
    });
  }

  async updateTitle(id: string, patch: TitlePatch, as: Principal): Promise<CatalogTitle> {
    return this.http.patch<CatalogTitle>(`/titles/${encodeURIComponent(id)}`, patch, {
      headers: await this.headers(as),
    });
  }

  async setStatus(id: string, status: string, as: Principal): Promise<CatalogTitle> {
    return this.http.post<CatalogTitle>(
      `/titles/${encodeURIComponent(id)}/status`,
      { status },
      { headers: await this.headers(as) },
    );
  }

  shutdown(): void {
    this.http.shutdown();
  }
}
