import { createInternalTokenVerifier, type Principal } from '@streampilot/auth/core';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { StreamPilotApi, type GuidelineDoc, type Title } from '../src/api';
import { createMcpServer } from '../src/server';

export const SECRET = 'test-internal-token-secret-0123456789abcdef';
export const CATALOG_URL = 'http://catalog.test';
export const AI_URL = 'http://ai.test';
export const WORKFLOW_URL = 'http://workflow.test';

export const EDITOR: Principal = { userId: 'u-editor', username: 'eddie', roles: ['editor'] };
export const VIEWER: Principal = { userId: 'u-viewer', username: 'vera', roles: ['viewer'] };

export const IDS = {
  heist: '11111111-1111-4111-8111-111111111111',
  cozy: '22222222-2222-4222-8222-222222222222',
  gone: '33333333-3333-4333-8333-333333333333',
  missing: '44444444-4444-4444-8444-444444444444',
};

export function title(id: string, name: string, extra: Partial<Title> = {}): Title {
  return {
    id,
    slug: name.toLowerCase().replaceAll(' ', '-'),
    type: 'MOVIE',
    parentId: null,
    seasonNumber: null,
    episodeNumber: null,
    name,
    synopsis: `${name}: the long synopsis.`,
    shortSynopsis: `${name} in a sentence.`,
    releaseYear: 2024,
    durationSec: 6000,
    maturityRating: 'PG_13',
    languages: ['en'],
    genres: ['thriller'],
    moods: ['tense'],
    tags: ['heist'],
    cast: [{ name: 'A. Actor', role: 'Lead' }],
    status: 'PUBLISHED',
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

export const TITLES = [title(IDS.heist, 'Orbit Heist'), title(IDS.cozy, 'Teacup Mysteries')];

export const GUIDELINES: GuidelineDoc[] = [
  { name: 'maturity-ratings', title: 'Maturity ratings', text: '# Maturity ratings\n\nRules.' },
  { name: 'metadata-style', title: 'Metadata style', text: '# Metadata style\n\nStyle.' },
];

export const REVIEW = {
  taskKey: '2251799813685300',
  titleId: IDS.heist,
  titleName: 'Orbit Heist',
  createdAt: '2026-12-13T10:00:00.000Z',
  revision: 0,
  moderationResult: 'NEEDS_ATTENTION',
  flagCount: 1,
  highestSeverity: 'MEDIUM',
};

export interface RecordedCall {
  method: string;
  url: URL;
  principal: Principal;
  body: unknown;
}

/**
 * A fake of the catalog and AI REST APIs. It verifies the internal token on every
 * call exactly as the real services do, and records who each call was made for.
 */
export function fakeServices(overrides: Record<string, () => Response> = {}): {
  fetch: typeof fetch;
  calls: RecordedCall[];
} {
  const verify = createInternalTokenVerifier(SECRET);
  const calls: RecordedCall[] = [];

  const fakeFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const headers = new Headers(init?.headers);
    const principal = await verify(headers.get('x-internal-token') ?? '');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init?.method ?? 'GET';
    calls.push({ method, url, principal, body });

    const key = `${method} ${url.origin}${url.pathname}`;
    const override = overrides[key];
    if (override !== undefined) return override();
    return route(method, url, principal);
  };
  return { fetch: fakeFetch, calls };
}

const ok = (body: unknown): Response => Response.json(body);
const error = (status: number, code: string, message: string): Response =>
  Response.json({ statusCode: status, code, message }, { status });

function route(method: string, url: URL, principal: Principal): Response {
  const path = url.pathname;
  const isEditor = principal.roles.some((role) => role === 'editor' || role === 'admin');

  if (url.origin === CATALOG_URL) {
    if (path === '/titles/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const limit = Number(url.searchParams.get('limit'));
      const items = TITLES.filter((t) => t.name.toLowerCase().includes(q)).slice(0, limit);
      return ok({ items, total: items.length });
    }
    if (path === '/titles') {
      const ids = (url.searchParams.get('ids') ?? '').split(',');
      return ok({ items: TITLES.filter((t) => ids.includes(t.id)), nextCursor: null });
    }
    if (path.startsWith('/titles/')) {
      const found = TITLES.find((t) => t.id === path.slice('/titles/'.length));
      return found === undefined ? error(404, 'TITLE_NOT_FOUND', 'No such title') : ok(found);
    }
    if (path.startsWith('/analytics/')) {
      if (!isEditor) return error(403, 'FORBIDDEN', 'Editors only');
      return ok({ path, days: Number(url.searchParams.get('days')) });
    }
  }
  if (url.origin === AI_URL) {
    if (method === 'POST' && path === '/search/semantic') {
      return ok({
        items: [
          { titleId: IDS.cozy, score: 0.03, matchedBy: ['VECTOR'], why: 'A gentle mystery.' },
          { titleId: IDS.gone, score: 0.02, matchedBy: ['TEXT'], why: 'Unpublished since.' },
        ],
        model: 'local:bge-small',
      });
    }
    if (path === '/guidelines') return ok({ items: GUIDELINES });
    if (path.startsWith('/guidelines/')) {
      const doc = GUIDELINES.find((d) => d.name === path.slice('/guidelines/'.length));
      return doc === undefined ? error(404, 'GUIDELINE_NOT_FOUND', 'No such document') : ok(doc);
    }
  }
  if (url.origin === WORKFLOW_URL && path === '/reviews') {
    if (!isEditor) return error(403, 'FORBIDDEN', 'Editors only');
    return ok([REVIEW]);
  }
  return error(404, 'NOT_FOUND', `No fake for ${method} ${url.href}`);
}

export function makeApi(fetchImpl: typeof fetch): StreamPilotApi {
  return new StreamPilotApi({
    catalogUrl: CATALOG_URL,
    aiUrl: AI_URL,
    workflowUrl: WORKFLOW_URL,
    internalTokenSecret: SECRET,
    timeoutMs: 2_000,
    fetch: fetchImpl,
  });
}

/** An MCP client connected in-process to a server built for `principal`. */
export async function connect(principal: Principal, fetchImpl: typeof fetch): Promise<Client> {
  const server = createMcpServer(makeApi(fetchImpl), principal);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

/** The text of a tool result's first content block, parsed as JSON. */
export function resultJson(result: { content?: unknown }): unknown {
  const content = result.content as { type: string; text?: string }[];
  const first = content[0];
  if (first?.type !== 'text' || first.text === undefined) throw new Error('No text content');
  return JSON.parse(first.text) as unknown;
}

export function resultText(result: { content?: unknown }): string {
  const content = result.content as { type: string; text?: string }[];
  return content[0]?.text ?? '';
}
