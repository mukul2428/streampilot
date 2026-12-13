import { hasRole, type Principal } from '@streampilot/auth/core';
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ApiError, type StreamPilotApi, type Title } from './api';

export const SERVER_INFO = { name: 'streampilot', version: '0.3.0' } as const;

const INSTRUCTIONS = [
  'Read-only access to the StreamPilot catalog, search and playback analytics.',
  'Use search_catalog for names and keywords; semantic_search for descriptions',
  '("cozy mystery set in a small town"). Title ids from either work with get_title.',
  'Analytics and review-queue tools are listed only for editors and admins.',
  'Editorial guidelines are resources: streampilot://guidelines/{name}.',
].join(' ');

/** Every tool only reads, and only from StreamPilot itself. */
const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

export const TITLE_URI = 'streampilot://titles/{id}';
export const GUIDELINE_URI = 'streampilot://guidelines/{name}';

/** What a tool returns for a title: the catalog record without asset URLs and timestamps. */
export function titleSummary(title: Title): Record<string, unknown> {
  return {
    id: title.id,
    name: title.name,
    type: title.type,
    releaseYear: title.releaseYear,
    maturityRating: title.maturityRating,
    genres: title.genres,
    moods: title.moods,
    shortSynopsis: title.shortSynopsis,
    status: title.status,
  };
}

function titleDetail(title: Title): Record<string, unknown> {
  return {
    ...titleSummary(title),
    slug: title.slug,
    synopsis: title.synopsis,
    durationSec: title.durationSec,
    languages: title.languages,
    tags: title.tags,
    cast: title.cast,
    ...(title.type === 'EPISODE'
      ? {
          parentId: title.parentId,
          seasonNumber: title.seasonNumber,
          episodeNumber: title.episodeNumber,
        }
      : {}),
    publishedAt: title.publishedAt,
    resourceUri: `streampilot://titles/${title.id}`,
  };
}

function json(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/**
 * Run a tool body and turn downstream failures into a tool error the model can
 * read and react to (MCP's `isError`), instead of a protocol error.
 */
async function safely(run: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return json(await run());
  } catch (error) {
    if (error instanceof ApiError) {
      return {
        isError: true,
        content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
      };
    }
    throw error;
  }
}

const titleId = z.uuid().describe('A title id, as returned by search_catalog or semantic_search');

/**
 * Build an MCP server for one caller. The HTTP transport builds one per request
 * (stateless), so the principal is fixed for the server's lifetime and every
 * downstream call carries it.
 */
export function createMcpServer(api: StreamPilotApi, principal: Principal): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });

  server.registerTool(
    'search_catalog',
    {
      title: 'Search the catalog',
      description:
        'Keyword search over published movies and series (names, synopsis, cast). ' +
        'Returns summaries with ids.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(100).describe('Words to look for'),
        limit: z.number().int().min(1).max(20).default(10),
      }),
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      safely(async () => {
        const titles = await api.searchCatalog(principal, query, limit);
        return { items: titles.map(titleSummary) };
      }),
  );

  server.registerTool(
    'get_title',
    {
      title: 'Get a title',
      description: 'Full metadata of one title: synopsis, rating, genres, moods, tags, cast.',
      inputSchema: z.object({ titleId }),
      annotations: READ_ONLY,
    },
    ({ titleId: id }) => safely(async () => titleDetail(await api.getTitle(principal, id))),
  );

  server.registerTool(
    'semantic_search',
    {
      title: 'Semantic search',
      description:
        'Find titles by meaning, from a natural-language description. Hybrid vector + ' +
        'keyword search; each hit says why it matched.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).describe('What the viewer is looking for'),
        limit: z.number().int().min(1).max(20).default(8),
      }),
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      safely(async () => {
        const hits = await api.semanticSearch(principal, query, limit);
        const titles = await api.titlesByIds(
          principal,
          hits.map((hit) => hit.titleId),
        );
        const byId = new Map(titles.map((title) => [title.id, title]));
        return {
          items: hits.flatMap((hit) => {
            const title = byId.get(hit.titleId);
            // A hit whose title was unpublished since it was indexed is left out.
            if (title === undefined) return [];
            return [{ ...titleSummary(title), matchedBy: hit.matchedBy, why: hit.why }];
          }),
        };
      }),
  );

  // Analytics and the review queue are for editors and admins. The catalog enforces this too; hiding the
  // tools just keeps a viewer's client from offering calls that would always fail.
  if (hasRole(principal, 'editor', 'admin')) {
    server.registerTool(
      'get_title_analytics',
      {
        title: 'Title playback analytics',
        description:
          'Daily starts, completions, watch time and playback errors for one title, ' +
          'plus errors by code, over the last N days (UTC).',
        inputSchema: z.object({
          titleId,
          days: z.number().int().min(1).max(90).default(7),
        }),
        annotations: READ_ONLY,
      },
      ({ titleId: id, days }) => safely(() => api.titleAnalytics(principal, id, days)),
    );

    server.registerTool(
      'get_top_playback_errors',
      {
        title: 'Top playback errors',
        description:
          'The most frequent playback error codes over the last N days, compared with ' +
          'the N days before, with the titles most affected by each.',
        inputSchema: z.object({
          days: z.number().int().min(1).max(90).default(7),
          limit: z.number().int().min(1).max(20).default(5),
        }),
        annotations: READ_ONLY,
      },
      ({ days, limit }) => safely(() => api.topPlaybackErrors(principal, days, limit)),
    );

    server.registerTool(
      'list_review_queue',
      {
        title: 'Content review queue',
        description:
          'Titles waiting for an editor in the content-approval workflow, oldest first: ' +
          'moderation result, number and highest severity of flags, and review round.',
        inputSchema: z.object({}),
        annotations: READ_ONLY,
      },
      () => safely(async () => ({ items: await api.reviewQueue(principal) })),
    );
  }

  server.registerResource(
    'title',
    // Not listable: the catalog is too large to enumerate. Clients read by id.
    new ResourceTemplate(TITLE_URI, { list: undefined }),
    {
      title: 'Catalog title',
      description: 'One title as JSON. Find ids with search_catalog or semantic_search.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = single(variables.id);
      if (!z.uuid().safeParse(id).success) throw new ResourceNotFoundError(uri.href);
      try {
        const title = await api.getTitle(principal, id);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify(titleDetail(title), null, 2),
            },
          ],
        };
      } catch (error) {
        throw notFoundOr(error, uri.href);
      }
    },
  );

  server.registerResource(
    'guideline',
    new ResourceTemplate(GUIDELINE_URI, {
      list: async () => {
        const docs = await api.guidelines(principal);
        return {
          resources: docs.map((doc) => ({
            uri: `streampilot://guidelines/${doc.name}`,
            name: doc.name,
            title: doc.title,
            mimeType: 'text/markdown',
          })),
        };
      },
      complete: {
        name: async (value) => {
          const docs = await api.guidelines(principal);
          return docs.map((doc) => doc.name).filter((name) => name.startsWith(value));
        },
      },
    }),
    {
      title: 'Editorial guideline',
      description: 'The editorial guidelines the StreamPilot agents follow (markdown).',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      try {
        const doc = await api.guideline(principal, single(variables.name));
        return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: doc.text }] };
      } catch (error) {
        throw notFoundOr(error, uri.href);
      }
    },
  );

  return server;
}

function single(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/** A 404 from the service becomes MCP's resource-not-found; anything else is rethrown. */
function notFoundOr(error: unknown, uri: string): unknown {
  if (error instanceof ApiError && error.status === 404) return new ResourceNotFoundError(uri);
  return error;
}
