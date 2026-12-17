/**
 * Shared by the BFF e2e suites: stub downstream services (with fault injection), catalog
 * fixtures and the handlers that answer like the real services.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { type AddressInfo, type Socket } from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { createAccessTokenVerifier } from '@streampilot/auth';
import { configureApp } from '@streampilot/nest-kit';
import { Redis } from 'ioredis';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { createRedis } from '../src/cache';
import { bffEnvSchema } from '../src/env';

export const ISSUER = 'http://keycloak.test/realms/streampilot';
export const AUDIENCE = 'streampilot-api';
export const SECRET = 'test-secret-that-is-at-least-32-characters';
export const USER_ID = '11111111-1111-4111-8111-111111111111';

// ---- stub downstream services -------------------------------------------------

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: IncomingHttpHeaders;
}
export interface Reply {
  status?: number;
  body?: unknown;
  /** Sent as is (e.g. a text/event-stream body) instead of JSON. */
  text?: string;
  contentType?: string;
}
export type Handler = (call: Call) => Reply;

/**
 * A fault the stub injects instead of (or before) answering:
 * - latency: answer after `ms`
 * - hang: never answer (the caller's timeout must fire)
 * - reset: drop the connection without a response
 * - down: refuse connections, as if the service had crashed
 */
export type Fault =
  { kind: 'latency'; ms: number } | { kind: 'hang' } | { kind: 'reset' } | { kind: 'down' };

export interface Stub {
  url: string;
  calls: Call[];
  handler: Handler;
  /** Injected fault; null answers normally. Set it with `stub.inject()`. */
  fault: Fault | null;
  /** Start (or stop) injecting a fault. `down` closes the port; anything else reopens it. */
  inject: (fault: Fault | null) => Promise<void>;
  close: () => Promise<void>;
}

/** A tiny HTTP server that records every call and answers with `stub.handler`. */
export async function startStub(handler: Handler): Promise<Stub> {
  const stub = { calls: [] as Call[], handler, fault: null } as Stub;
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stub');
      const call: Call = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body: raw ? JSON.parse(raw) : undefined,
        headers: req.headers,
      };
      stub.calls.push(call);
      const answer = () => {
        const reply = stub.handler(call);
        res.writeHead(reply.status ?? 200, {
          'content-type': reply.contentType ?? 'application/json',
        });
        if (reply.text !== undefined) res.end(reply.text);
        else res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
      };
      const fault = stub.fault;
      if (fault?.kind === 'hang') return;
      if (fault?.kind === 'reset') {
        req.socket.destroy();
        return;
      }
      if (fault?.kind === 'latency') setTimeout(answer, fault.ms);
      else answer();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const listen = (port: number) =>
    new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const stop = () =>
    new Promise<void>((resolve) => {
      // Hung and kept-alive connections would keep the server open: cut them.
      for (const socket of sockets) socket.destroy();
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => {
        resolve();
      });
    });

  await listen(0);
  const port = (server.address() as AddressInfo).port;
  stub.url = `http://127.0.0.1:${port}`;
  stub.inject = async (fault) => {
    stub.fault = fault;
    if (fault?.kind === 'down') await stop();
    else if (!server.listening) await listen(port);
  };
  stub.close = stop;
  return stub;
}

// ---- catalog fixtures ---------------------------------------------------------

export const titleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const SERIES_ID = titleId(900);

export function catalogTitle(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: titleId(n),
    slug: `title-${n}`,
    type: 'MOVIE',
    parentId: null,
    seasonNumber: null,
    episodeNumber: null,
    name: `Title ${n}`,
    synopsis: `The full synopsis of title ${n}.`,
    shortSynopsis: `Short ${n}.`,
    releaseYear: 2020,
    durationSec: 6000,
    maturityRating: 'U_A_13',
    languages: ['en'],
    genres: ['Drama'],
    moods: [],
    tags: [],
    cast: [],
    posterUrl: `https://picsum.photos/seed/title-${n}-poster/600/900`,
    backdropUrl: null,
    status: 'PUBLISHED',
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export const TITLES = new Map(
  Array.from({ length: 30 }, (_, i) => catalogTitle(i + 1)).map((t) => [t.id, t]),
);
TITLES.set(SERIES_ID, catalogTitle(900, { type: 'SERIES', slug: 'a-series', durationSec: null }));
export const EPISODE = catalogTitle(901, {
  type: 'EPISODE',
  slug: 'a-series-s1e1',
  parentId: SERIES_ID,
  seasonNumber: 1,
  episodeNumber: 1,
});
TITLES.set(EPISODE.id, EPISODE);

export const COLLECTIONS = [
  {
    id: 'c1',
    slug: 'trending-now',
    name: 'Trending now',
    sortOrder: 1,
    titleIds: Array.from({ length: 30 }, (_, i) => titleId(i + 1)),
    deviceTargets: ['WEB', 'MOBILE', 'SMART_TV', 'STB'],
  },
  {
    id: 'c2',
    slug: 'short-rail',
    name: 'Short rail',
    sortOrder: 2,
    titleIds: [titleId(1), titleId(2), titleId(3)],
    deviceTargets: ['WEB'],
  },
  // More rails than a set-top box may show (its limit is 4).
  ...[1, 2, 3, 4, 5].map((n) => ({
    id: `stb-${n}`,
    slug: `stb-rail-${n}`,
    name: `Set-top box rail ${n}`,
    sortOrder: 10 + n,
    titleIds: [titleId(n)],
    deviceTargets: ['STB'],
  })),
];

export const METADATA = {
  synopsis: 'A crew robs a vault.',
  shortSynopsis: 'A heist.',
  genres: ['Thriller'],
  moods: ['tense'],
  tags: ['heist'],
  maturityRating: 'UA13',
};

export function workflowHandler(call: Call): Reply {
  if (call.method === 'POST' && call.path === '/uploads') {
    return {
      status: 201,
      body: {
        titleId: titleId(90),
        slug: 'new-film',
        objectKey: `uploads/${titleId(90)}/cut.mp4`,
        uploadUrl: 'http://s3.test/put',
        method: 'PUT',
        headers: { 'content-type': 'video/mp4', 'x-amz-meta-uploaded-by': USER_ID },
        expiresAt: '2026-12-13T12:00:00Z',
      },
    };
  }
  if (call.path === '/reviews') {
    return {
      body: [
        {
          taskKey: '2251799813685400',
          titleId: titleId(90),
          titleName: 'New Film',
          createdAt: '2026-12-13T10:00:00Z',
          revision: 0,
          moderationResult: 'NEEDS_ATTENTION',
          flagCount: 1,
          highestSeverity: null,
        },
      ],
    };
  }
  if (call.path === '/reviews/2251799813685400') {
    return {
      body: {
        taskKey: '2251799813685400',
        processInstanceKey: '1',
        titleId: titleId(90),
        createdAt: '2026-12-13T10:00:00Z',
        revision: 0,
        maxRevisions: 2,
        current: {
          ...METADATA,
          name: 'New Film',
          slug: 'new-film',
          type: 'MOVIE',
          status: 'IN_REVIEW',
          releaseYear: null,
          languages: [],
        },
        proposal: METADATA,
        model: 'qwen3:4b-instruct',
        promptVersion: 'metadata.v2',
        confidence: 0.9,
        moderationResult: 'NEEDS_ATTENTION',
        flags: [{ code: 'VIOLENCE', severity: 'MEDIUM', message: 'Violent synopsis' }],
        previousNotes: null,
      },
    };
  }
  if (call.path === '/reviews/2251799813685400/decision') {
    return {
      body: { taskKey: '2251799813685400', decision: (call.body as { decision: string }).decision },
    };
  }
  return { status: 404, body: { statusCode: 404, code: 'REVIEW_NOT_FOUND', message: 'gone' } };
}

export function catalogHandler(call: Call): Reply {
  if (call.path === '/collections') {
    const device = call.query.get('device');
    return { body: COLLECTIONS.filter((c) => c.deviceTargets.includes(device ?? '')) };
  }
  if (call.path === '/titles' && call.query.get('status')) {
    const status = call.query.get('status');
    const items =
      status === 'IN_REVIEW'
        ? [{ ...catalogTitle(90), status, updatedAt: '2026-12-13T10:00:00Z' }]
        : status === 'DRAFT'
          ? [{ ...catalogTitle(91), status, updatedAt: '2026-12-13T11:00:00Z' }]
          : [];
    return { body: { items, nextCursor: null } };
  }
  if (call.path === '/titles') {
    const ids = (call.query.get('ids') ?? '').split(',');
    return { body: { items: ids.flatMap((id) => TITLES.get(id) ?? []), nextCursor: null } };
  }
  if (call.path === '/titles/search') {
    const items = [...TITLES.values()].filter((t) => t.name.includes(call.query.get('q') ?? ''));
    const limit = Number(call.query.get('limit'));
    return { body: { items: items.slice(0, limit), total: items.length } };
  }
  if (call.path === '/analytics/top-errors') {
    return {
      body: {
        days: Number(call.query.get('days')),
        from: '2026-12-07',
        to: '2026-12-13',
        totalStarts: 1000,
        totalErrors: 40,
        items: [
          {
            code: 'MANIFEST_TIMEOUT',
            count: 30,
            previousCount: 5,
            titles: [{ titleId: titleId(1), name: 'Title 1', count: 20 }],
          },
        ],
      },
    };
  }
  if (call.path === `/analytics/titles/${titleId(1)}`) {
    const day = { starts: 100, completes: 60, errors: 2, avgBitrateKbps: 3000 };
    return {
      body: {
        titleId: titleId(1),
        name: 'Title 1',
        days: 1,
        from: '2026-12-13',
        to: '2026-12-13',
        totals: {
          ...day,
          completionRate: 0.6,
          errorRate: 0.02,
          avgStartupMs: 900,
          rebufferRatio: 0.01,
        },
        daily: [{ ...day, date: '2026-12-13', avgStartupMs: 900, rebufferRatio: 0.01 }],
        errorsByCode: [{ code: 'MANIFEST_TIMEOUT', count: 2 }],
      },
    };
  }
  if (call.path === `/titles/${SERIES_ID}/seasons`) return { body: [1] };
  if (call.path === `/titles/${SERIES_ID}/episodes`) return { body: [EPISODE] };
  const bySlug = /^\/titles\/by-slug\/(.+)$/.exec(call.path);
  if (bySlug) {
    const title = [...TITLES.values()].find((t) => t.slug === bySlug[1]);
    return title
      ? { body: title }
      : { status: 404, body: { statusCode: 404, code: 'TITLE_NOT_FOUND', message: 'Not found' } };
  }
  return { status: 404, body: { statusCode: 404, code: 'NOT_FOUND', message: call.path } };
}

/** Even-numbered titles need an upgrade; the series (and so its episodes) is granted. */
export function entitlementHandler(call: Call): Reply {
  if (call.path === '/check') {
    const { titleIds } = call.body as { titleIds: string[] };
    return {
      body: {
        plan: 'BASIC',
        results: titleIds.map((id) => {
          const n = Number(id.slice(-12));
          const reason =
            id === SERIES_ID ? 'GRANT' : n % 2 === 0 ? 'UPGRADE_REQUIRED' : 'SUBSCRIPTION';
          return { titleId: id, entitled: reason !== 'UPGRADE_REQUIRED', reason };
        }),
      },
    };
  }
  const device = {
    deviceId: 'web-00000001',
    deviceType: 'WEB',
    name: 'Chrome on Mac',
    registeredAt: '2026-12-01T00:00:00.000Z',
    lastSeen: '2026-12-12T00:00:00.000Z',
  };
  if (call.path === `/users/${USER_ID}/devices`) return { body: [device] };
  if (call.path.startsWith(`/users/${USER_ID}/devices/`)) {
    if (call.method === 'DELETE') return { status: 204 };
    const { deviceType, name } = call.body as { deviceType: string; name: string };
    return { status: 201, body: { ...device, deviceType, name } };
  }
  if (call.path.endsWith('/profile')) {
    return {
      body: {
        userId: USER_ID,
        plan: 'BASIC',
        country: 'IN',
        maxStreams: 2,
        maxDevices: 5,
        deviceCount: 1,
      },
    };
  }
  return { status: 404, body: { statusCode: 404, code: 'NOT_FOUND', message: call.path } };
}

export function playbackHandler(call: Call): Reply {
  if (call.method === 'POST' && call.path === '/sessions') {
    return {
      status: 201,
      body: {
        sessionId: 'session-1',
        titleId: (call.body as { titleId: string }).titleId,
        manifestUrl: 'https://streams.test/main.m3u8',
        heartbeatIntervalSec: 30,
        expiresAt: '2026-12-12T12:00:00.000Z',
        resumePositionSec: 0,
      },
    };
  }
  if (call.path === '/sessions/session-1/heartbeat') {
    return { body: { expiresAt: '2026-12-12T12:01:30.000Z', heartbeatIntervalSec: 30 } };
  }
  if (call.path === '/sessions/session-1/events') return { status: 202 };
  if (call.method === 'DELETE' && call.path === '/sessions/session-1') return { status: 204 };
  if (call.path === `/users/${USER_ID}/progress`) {
    return {
      body: [
        {
          titleId: titleId(1),
          positionSec: 1500,
          durationSec: 6000,
          completed: false,
          updatedAt: 'u1',
        },
        // Unpublished since it was watched: the catalog no longer returns it.
        { titleId: titleId(777), positionSec: 60, completed: false, updatedAt: 'u2' },
        { titleId: titleId(3), positionSec: 120, completed: false, updatedAt: 'u3' },
      ],
    };
  }
  return { status: 404, body: { statusCode: 404, code: 'NOT_FOUND', message: call.path } };
}

/** Semantic search finds titles 3 and 777 (unpublished since embedding); similar to 1 is 2, 3. */
export function aiHandler(call: Call): Reply {
  if (call.method === 'POST' && call.path === '/search/semantic') {
    return {
      body: {
        items: [
          {
            titleId: titleId(3),
            score: 0.032,
            matchedBy: ['VECTOR', 'KEYWORD'],
            why: 'Matches Drama',
          },
          { titleId: titleId(777), score: 0.016, matchedBy: ['VECTOR'], why: 'Gone' },
          { titleId: titleId(5), score: 0.015, matchedBy: ['VECTOR'], why: 'Close in meaning' },
        ],
        model: 'fake:test',
      },
    };
  }
  if (
    call.path === `/titles/${titleId(1)}/similar` ||
    call.path === `/titles/${SERIES_ID}/similar`
  ) {
    return {
      body: {
        items: [
          { titleId: titleId(2), score: 0.9 },
          { titleId: titleId(3), score: 0.8 },
        ],
      },
    };
  }
  if (/^\/titles\/[^/]+\/similar$/.test(call.path)) return { body: { items: [] } };
  return opsAiHandler(call);
}

export const THREAD_ID = '22222222-2222-4222-8222-222222222222';
export const COPILOT_ANSWER = {
  threadId: THREAD_ID,
  agent: 'analytics',
  answer: 'MANIFEST_TIMEOUT is the top error.',
  blocked: false,
  citations: [
    { kind: 'title', id: titleId(1), label: 'Title 1' },
    { kind: 'guideline', id: 'maturity-ratings#2', label: 'maturity-ratings: Rules' },
  ],
  toolCalls: [{ tool: 'get_top_errors', args: { days: 3 } }],
  pendingActions: [],
};
export const SSE_BODY = [
  `event: thread\ndata: {"threadId": "${THREAD_ID}"}\n\n`,
  'event: token\ndata: {"text": "MANIFEST"}\n\n',
  'event: answer\ndata: {"text": "MANIFEST_TIMEOUT"}\n\n',
  'event: done\ndata: {}\n\n',
].join('');

export function opsAiHandler(call: Call): Reply {
  const streaming = (call.body as { stream?: boolean } | undefined)?.stream === true;
  if (call.path === '/copilot/chat' || call.path === `/copilot/threads/${THREAD_ID}/confirm`) {
    if ((call.body as { message?: string }).message === 'busy') {
      return { status: 409, body: { statusCode: 409, code: 'CONFIRMATION_PENDING', message: 'x' } };
    }
    return streaming
      ? { text: SSE_BODY, contentType: 'text/event-stream' }
      : { body: COPILOT_ANSWER };
  }
  if (call.path === '/usage') {
    return {
      body: {
        days: Number(call.query.get('days')),
        totalCostUsd: 0.01,
        totalSavedUsd: 0.002,
        cacheHitRate: 0.25,
        rows: [
          {
            agent: 'copilot_analytics',
            operation: 'chat',
            provider: 'ollama',
            model: 'qwen3:4b-instruct',
            calls: 4,
            cacheHits: 1,
            inputTokens: 900,
            outputTokens: 120,
            costUsd: 0,
            savedUsd: 0,
            avgLatencyMs: 2100,
          },
        ],
        guardrails: [{ stage: 'input', rule: 'ignore_instructions', action: 'blocked', events: 2 }],
      },
    };
  }
  if (call.path === '/copilot/threads') {
    return {
      body: { items: [{ id: THREAD_ID, title: 'Top errors', createdAt: 'c', updatedAt: 'u' }] },
    };
  }
  if (call.path === `/copilot/threads/${THREAD_ID}/messages`) {
    return {
      body: {
        items: [
          {
            id: 'm1',
            role: 'user',
            content: 'Top errors?',
            toolCalls: [],
            citations: [],
            createdAt: 'c',
          },
        ],
        pendingActions: [
          { toolCallId: 'call-1', tool: 'update_title_tags', args: { add: ['heist'] } },
        ],
      },
    };
  }
  if (call.path === `/enrich/${titleId(1)}`) {
    return {
      body: {
        id: 'p1',
        titleId: titleId(1),
        proposal: {
          synopsis: 'S',
          shortSynopsis: 's',
          genres: ['Drama'],
          moods: ['tense'],
          tags: ['heist', 'city'],
          maturityRating: 'UA13',
          ratingRule: 'rule',
          note: 'note',
        },
        checks: { attempts: 1 },
        citations: ['metadata-style#1'],
      },
    };
  }
  if (call.path === `/moderate/${titleId(1)}`) {
    return {
      body: {
        id: 'mod1',
        titleId: titleId(1),
        verdict: 'REVIEW',
        issues: [
          {
            source: 'rules',
            rule: 'rating_check_2',
            severity: 'REVIEW',
            message: 'm',
            citation: null,
          },
        ],
        modelChecked: false,
      },
    };
  }
  return { status: 404, body: { statusCode: 404, code: 'NOT_FOUND', message: call.path } };
}

// ---- the app under test ---------------------------------------------------------

export interface Stubs {
  catalog: Stub;
  entitlement: Stub;
  playback: Stub;
  ai: Stub;
  workflow: Stub;
}

export interface Bff {
  app: INestApplication;
  stubs: Stubs;
  redisContainer: StartedRedisContainer;
  /** The app's own Redis client (fails fast, 250 ms). */
  redis: Redis;
  /** A patient client for test setup, so a busy CI runner cannot make flushall time out. */
  admin: Redis;
  signingKey: CryptoKey;
  /** An access token for the demo viewer. */
  token: string;
  signToken: (key: CryptoKey, claims?: Record<string, unknown>) => Promise<string>;
  /** POST a GraphQL operation; `bearer: null` sends no token. */
  gql: (query: string, variables?: object, bearer?: string | null) => request.Test;
  close: () => Promise<void>;
}

/**
 * Redis in a container, stub downstream services, and the BFF wired to both. `env` overrides
 * the BFF's settings, e.g. a lower rate limit.
 */
export async function startBff(env: Record<string, string> = {}): Promise<Bff> {
  const redisContainer = await new RedisContainer('redis:7-alpine').start();
  const redis = createRedis(redisContainer.getConnectionUrl());
  const admin = new Redis(redisContainer.getConnectionUrl());
  // The client does not queue commands while offline, so wait for the connection.
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));

  const [catalog, entitlement, playback, ai, workflow] = await Promise.all([
    startStub(catalogHandler),
    startStub(entitlementHandler),
    startStub(playbackHandler),
    startStub(aiHandler),
    startStub(workflowHandler),
  ]);
  const stubs: Stubs = { catalog, entitlement, playback, ai, workflow };

  const signToken = (key: CryptoKey, claims: Record<string, unknown> = {}) =>
    // `claims.sub` signs in as another user.
    new SignJWT({ sub: USER_ID, preferred_username: 'viewer', groups: ['/viewer'], ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);

  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
  const verifier = createAccessTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    keys: createLocalJWKSet({ keys: [jwk] }),
  });
  const token = await signToken(privateKey);

  const bffEnv = bffEnvSchema.parse({
    NODE_ENV: 'test',
    SERVICE_NAME: 'bff',
    PORT: '4000',
    LOG_LEVEL: 'silent',
    OIDC_ISSUER_URL: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    REDIS_URL: redisContainer.getConnectionUrl(),
    CATALOG_URL: catalog.url,
    ENTITLEMENT_URL: entitlement.url,
    PLAYBACK_URL: playback.url,
    AI_URL: ai.url,
    WORKFLOW_URL: workflow.url,
    INTERNAL_TOKEN_SECRET: SECRET,
    GRAPHQL_MAX_DEPTH: '6',
    GRAPHQL_MAX_COMPLEXITY: '3000',
    ...env,
  });
  const app = await NestFactory.create(AppModule.forEnv(bffEnv, { verifier, redis }), {
    logger: false,
  });
  configureApp(app, { title: 'BFF test', description: 'test', docs: false });
  await app.init();

  const gql = (query: string, variables?: object, bearer: string | null = token) => {
    const call = request(app.getHttpServer())
      .post('/graphql')
      .set('content-type', 'application/json');
    if (bearer) void call.set('authorization', `Bearer ${bearer}`);
    return call.send({ query, variables });
  };

  return {
    app,
    stubs,
    redisContainer,
    redis,
    admin,
    signingKey: privateKey,
    token,
    signToken,
    gql,
    close: async () => {
      await app.close();
      await Promise.all(Object.values(stubs).map((stub) => stub.close()));
      admin.disconnect();
      await redisContainer.stop();
    },
  };
}
