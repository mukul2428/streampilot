import 'reflect-metadata';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import {
  createAccessTokenVerifier,
  createInternalTokenVerifier,
  INTERNAL_TOKEN_HEADER,
} from '@streampilot/auth';
import { configureApp } from '@streampilot/nest-kit';
import { Redis } from 'ioredis';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { createRedis } from '../src/cache';
import { bffEnvSchema } from '../src/env';

const ISSUER = 'http://keycloak.test/realms/streampilot';
const AUDIENCE = 'streampilot-api';
const SECRET = 'test-secret-that-is-at-least-32-characters';
const USER_ID = '11111111-1111-4111-8111-111111111111';

// ---- stub downstream services -------------------------------------------------

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: IncomingHttpHeaders;
}
interface Reply {
  status?: number;
  body?: unknown;
  /** Sent as is (e.g. a text/event-stream body) instead of JSON. */
  text?: string;
  contentType?: string;
}
type Handler = (call: Call) => Reply;

interface Stub {
  url: string;
  calls: Call[];
  handler: Handler;
  close: () => Promise<void>;
}

/** A tiny HTTP server that records every call and answers with `stub.handler`. */
async function startStub(handler: Handler): Promise<Stub> {
  const stub = { calls: [] as Call[], handler } as Stub;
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
      const reply = stub.handler(call);
      res.writeHead(reply.status ?? 200, {
        'content-type': reply.contentType ?? 'application/json',
      });
      if (reply.text !== undefined) res.end(reply.text);
      else res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.close = () =>
    new Promise((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  return stub;
}

// ---- catalog fixtures ---------------------------------------------------------

const titleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SERIES_ID = titleId(900);

function catalogTitle(n: number, overrides: Record<string, unknown> = {}) {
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

const TITLES = new Map(
  Array.from({ length: 30 }, (_, i) => catalogTitle(i + 1)).map((t) => [t.id, t]),
);
TITLES.set(SERIES_ID, catalogTitle(900, { type: 'SERIES', slug: 'a-series', durationSec: null }));
const EPISODE = catalogTitle(901, {
  type: 'EPISODE',
  slug: 'a-series-s1e1',
  parentId: SERIES_ID,
  seasonNumber: 1,
  episodeNumber: 1,
});
TITLES.set(EPISODE.id, EPISODE);

const COLLECTIONS = [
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
];

const METADATA = {
  synopsis: 'A crew robs a vault.',
  shortSynopsis: 'A heist.',
  genres: ['Thriller'],
  moods: ['tense'],
  tags: ['heist'],
  maturityRating: 'UA13',
};

function workflowHandler(call: Call): Reply {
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

function catalogHandler(call: Call): Reply {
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
function entitlementHandler(call: Call): Reply {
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

function playbackHandler(call: Call): Reply {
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
function aiHandler(call: Call): Reply {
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

const THREAD_ID = '22222222-2222-4222-8222-222222222222';
const COPILOT_ANSWER = {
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
const SSE_BODY = [
  `event: thread\ndata: {"threadId": "${THREAD_ID}"}\n\n`,
  'event: token\ndata: {"text": "MANIFEST"}\n\n',
  'event: answer\ndata: {"text": "MANIFEST_TIMEOUT"}\n\n',
  'event: done\ndata: {}\n\n',
].join('');

function opsAiHandler(call: Call): Reply {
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

// ---- the suite ----------------------------------------------------------------

describe('BFF GraphQL', () => {
  let redisContainer: StartedRedisContainer;
  let redis: Redis;
  let admin: Redis;
  let app: INestApplication;
  let catalog: Stub;
  let entitlement: Stub;
  let playback: Stub;
  let ai: Stub;
  let workflow: Stub;
  let signingKey: CryptoKey;
  let token: string;

  async function signToken(key: CryptoKey, claims: Record<string, unknown> = {}) {
    return new SignJWT({ preferred_username: 'viewer', groups: ['/viewer'], ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(USER_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
  }

  const gql = (query: string, variables?: object, bearer: string | null = token) => {
    const call = request(app.getHttpServer())
      .post('/graphql')
      .set('content-type', 'application/json');
    if (bearer) void call.set('authorization', `Bearer ${bearer}`);
    return call.send({ query, variables });
  };

  const resetCalls = () => {
    for (const stub of [catalog, entitlement, playback, ai, workflow]) stub.calls.length = 0;
    ai.handler = aiHandler;
  };

  beforeAll(async () => {
    redisContainer = await new RedisContainer('redis:7-alpine').start();
    redis = createRedis(redisContainer.getConnectionUrl());
    // The app's client fails fast (250 ms); test setup uses its own, patient client so a busy
    // CI runner cannot make flushall time out.
    admin = new Redis(redisContainer.getConnectionUrl());
    // The client does not queue commands while offline, so wait for the connection.
    if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));

    [catalog, entitlement, playback, ai, workflow] = await Promise.all([
      startStub(catalogHandler),
      startStub(entitlementHandler),
      startStub(playbackHandler),
      startStub(aiHandler),
      startStub(workflowHandler),
    ]);

    const { publicKey, privateKey } = await generateKeyPair('RS256');
    signingKey = privateKey;
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
    const verifier = createAccessTokenVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: createLocalJWKSet({ keys: [jwk] }),
    });
    token = await signToken(signingKey);

    const env = bffEnvSchema.parse({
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
    });
    app = await NestFactory.create(AppModule.forEnv(env, { verifier, redis }), { logger: false });
    configureApp(app, { title: 'BFF test', description: 'test', docs: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([catalog, entitlement, playback, ai, workflow].map((stub) => stub.close()));
    admin.disconnect();
    await redisContainer.stop();
  });

  beforeEach(async () => {
    resetCalls();
    await admin.flushall();
  });

  describe('authentication', () => {
    it('rejects a request without a token', async () => {
      const res = await gql('{ me { id } }', undefined, null).expect(200);
      expect(res.body.errors[0].extensions.code).toBe('UNAUTHENTICATED');
      expect(entitlement.calls).toHaveLength(0);
    });

    it('rejects a token signed by another key', async () => {
      const { privateKey } = await generateKeyPair('RS256');
      const forged = await signToken(privateKey);
      const res = await gql('{ me { id } }', undefined, forged).expect(200);
      expect(res.body.errors[0].extensions.code).toBe('UNAUTHENTICATED');
    });

    it('leaves the health checks public', async () => {
      const res = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(res.body.checks.redis.status).toBe('up');
    });

    it('calls services with a short-lived internal token for the signed-in user', async () => {
      const res = await gql('{ me { id username plan maxStreams roles } }').expect(200);
      expect(res.body.data.me).toEqual({
        id: USER_ID,
        username: 'viewer',
        plan: 'BASIC',
        maxStreams: 2,
        roles: ['viewer'],
      });
      const forwarded = entitlement.calls[0]?.headers[INTERNAL_TOKEN_HEADER];
      const principal = await createInternalTokenVerifier(SECRET)(String(forwarded));
      expect(principal.userId).toBe(USER_ID);
      // The user's own access token is never passed downstream.
      expect(entitlement.calls[0]?.headers.authorization).toBeUndefined();
    });
  });

  describe('home', () => {
    const HOME = `query Home($device: DeviceType!, $first: Int!) {
      home(device: $device) {
        slug
        items(first: $first) {
          totalCount
          pageInfo { hasNextPage endCursor }
          edges { node { id poster(device: $device) { url width height } entitlement { entitled reason } } }
        }
      }
    }`;

    it('returns rails for the device, with sized images and entitlement', async () => {
      const res = await gql(HOME, { device: 'WEB', first: 5 }).expect(200);
      expect(res.body.errors).toBeUndefined();
      const rails = res.body.data.home;
      expect(rails.map((r: { slug: string }) => r.slug)).toEqual(['trending-now', 'short-rail']);
      expect(rails[0].items.totalCount).toBe(30);
      expect(rails[0].items.pageInfo.hasNextPage).toBe(true);
      expect(rails[0].items.edges[0].node.poster).toEqual({
        url: 'https://picsum.photos/seed/title-1-poster/300/450',
        width: 300,
        height: 450,
      });
      expect(rails[0].items.edges[0].node.entitlement).toEqual({
        entitled: true,
        reason: 'SUBSCRIPTION',
      });
      expect(rails[0].items.edges[1].node.entitlement).toEqual({
        entitled: false,
        reason: 'UPGRADE_REQUIRED',
      });
      expect(rails[1].items.pageInfo.hasNextPage).toBe(false);
    });

    it('batches titles and entitlement into one call each across all rails (DataLoader)', async () => {
      await gql(HOME, { device: 'WEB', first: 5 }).expect(200);
      const titleCalls = catalog.calls.filter((c) => c.path === '/titles');
      expect(titleCalls).toHaveLength(1);
      // The two rails overlap on titles 1-3; each id is fetched once.
      expect(titleCalls[0]?.query.get('ids')?.split(',')).toHaveLength(5);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('clamps page size to the device limit and serves smaller artwork on mobile', async () => {
      const res = await gql(HOME, { device: 'MOBILE', first: 50 }).expect(200);
      const rails = res.body.data.home;
      expect(rails.map((r: { slug: string }) => r.slug)).toEqual(['trending-now']);
      expect(rails[0].items.edges).toHaveLength(12);
      expect(rails[0].items.edges[0].node.poster.width).toBe(200);
    });

    it('pages through a rail with the end cursor', async () => {
      const first = await gql(HOME, { device: 'WEB', first: 10 }).expect(200);
      const cursor = first.body.data.home[0].items.pageInfo.endCursor;
      const res = await gql(
        `query($after: String) { home(device: WEB) { items(first: 10, after: $after) { edges { node { id } } } } }`,
        { after: cursor },
      ).expect(200);
      expect(res.body.data.home[0].items.edges[0].node.id).toBe(titleId(11));
    });

    it('caches the rail layout per device in Redis', async () => {
      await gql(HOME, { device: 'WEB', first: 1 }).expect(200);
      await gql(HOME, { device: 'WEB', first: 1 }).expect(200);
      expect(catalog.calls.filter((c) => c.path === '/collections')).toHaveLength(1);
      // Entitlement is per user and is never cached.
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(2);

      await gql(HOME, { device: 'SMART_TV', first: 1 }).expect(200);
      expect(catalog.calls.filter((c) => c.path === '/collections')).toHaveLength(2);
    });

    it('rejects an invalid cursor with a stable code', async () => {
      const res = await gql('{ home(device: WEB) { items(after: "bogus") { totalCount } } }');
      expect(res.body.errors[0].extensions.code).toBe('INVALID_CURSOR');
    });
  });

  describe('title', () => {
    it('returns null for an unknown slug', async () => {
      const res = await gql('{ title(slug: "nope") { id } }').expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.title).toBeNull();
    });

    it('checks an episode against its series, so a series grant covers its episodes', async () => {
      const res = await gql(
        '{ title(slug: "a-series-s1e1") { type synopsis(length: SHORT) entitlement { reason } } }',
      ).expect(200);
      expect(res.body.data.title).toEqual({
        type: 'EPISODE',
        synopsis: 'Short 901.',
        entitlement: { reason: 'GRANT' },
      });
      const check = entitlement.calls.find((c) => c.path === '/check');
      expect((check?.body as { titleIds: string[] }).titleIds).toEqual([SERIES_ID]);
    });
  });

  describe('viewer flows', () => {
    it('searches, priming titles so their entitlement is checked in one batch', async () => {
      const res = await gql(
        '{ search(query: " Title 1", first: 5) { query totalCount items { slug entitlement { entitled } } } }',
      ).expect(200);
      expect(res.body.data.search.query).toBe('Title 1');
      expect(res.body.data.search.items).toHaveLength(5);
      expect(catalog.calls.find((c) => c.path === '/titles/search')?.query.get('limit')).toBe('5');
      // Search results are primed into the DataLoader: no second catalog lookup.
      expect(catalog.calls.filter((c) => c.path === '/titles')).toHaveLength(0);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('searches by meaning, hydrating titles in one batch and dropping unpublished ones', async () => {
      const res = await gql(
        '{ semanticSearch(query: "  a quiet drama  ", first: 3) { score matchedBy why title { slug entitlement { entitled } } } }',
      ).expect(200);
      expect(res.body.data.semanticSearch).toEqual([
        {
          score: 0.032,
          matchedBy: ['VECTOR', 'KEYWORD'],
          why: 'Matches Drama',
          title: { slug: 'title-3', entitlement: { entitled: true } },
        },
        {
          score: 0.015,
          matchedBy: ['VECTOR'],
          why: 'Close in meaning',
          title: { slug: 'title-5', entitlement: { entitled: true } },
        },
      ]);
      const call = ai.calls.find((c) => c.path === '/search/semantic');
      expect(call?.body).toEqual({ query: 'a quiet drama', limit: 3 });
      expect(call?.headers[INTERNAL_TOKEN_HEADER]).toBeTruthy();
      expect(catalog.calls.filter((c) => c.path === '/titles')).toHaveLength(1);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('falls back to keyword search when the AI service fails', async () => {
      ai.handler = () => ({
        status: 503,
        body: { statusCode: 503, code: 'DEPENDENCY_UNAVAILABLE' },
      });
      const res = await gql(
        '{ semanticSearch(query: "Title 2", first: 2) { matchedBy why title { slug } } }',
      ).expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.semanticSearch).toEqual([
        {
          matchedBy: ['KEYWORD'],
          why: 'Matched by keyword (smart search is unavailable right now)',
          title: { slug: 'title-2' },
        },
        {
          matchedBy: ['KEYWORD'],
          why: 'Matched by keyword (smart search is unavailable right now)',
          title: { slug: 'title-20' },
        },
      ]);
    });

    it('lists similar titles, using the series for an episode, and caches the ids', async () => {
      const query = '{ title(slug: "title-1") { similar(limit: 2) { slug } } }';
      const res = await gql(query).expect(200);
      expect(res.body.data.title.similar).toEqual([{ slug: 'title-2' }, { slug: 'title-3' }]);
      await gql(query).expect(200);
      expect(ai.calls.filter((c) => c.path.endsWith('/similar'))).toHaveLength(1);

      const episode = await gql('{ title(slug: "a-series-s1e1") { similar { slug } } }').expect(
        200,
      );
      expect(episode.body.data.title.similar).toEqual([{ slug: 'title-2' }, { slug: 'title-3' }]);
      expect(ai.calls.at(-1)?.path).toBe(`/titles/${SERIES_ID}/similar`);
    });

    it('returns no similar titles when the AI service fails', async () => {
      ai.handler = () => ({ status: 500, body: { statusCode: 500, code: 'INTERNAL' } });
      const res = await gql('{ title(slug: "title-4") { similar { slug } } }').expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.title.similar).toEqual([]);
    });

    it('rejects an empty search', async () => {
      const res = await gql('{ search(query: "   ") { totalCount } }');
      expect(res.body.errors[0].extensions.code).toBe('BAD_REQUEST');
    });

    it('shows a series with its seasons and episodes, and an episode with its series', async () => {
      const res = await gql(
        '{ title(slug: "a-series") { seasons episodes(season: 1) { slug series { slug } } } }',
      ).expect(200);
      expect(res.body.data.title).toEqual({
        seasons: [1],
        episodes: [{ slug: 'a-series-s1e1', series: { slug: 'a-series' } }],
      });
      expect(catalog.calls.find((c) => c.path.endsWith('/episodes'))?.query.get('season')).toBe(
        '1',
      );
    });

    it('lists, registers and removes devices', async () => {
      const list = await gql('{ myDevices { id type name } }').expect(200);
      expect(list.body.data.myDevices).toEqual([
        { id: 'web-00000001', type: 'WEB', name: 'Chrome on Mac' },
      ]);

      const registered = await gql(
        'mutation { registerDevice(input: { deviceId: "tv-00000001", type: SMART_TV, name: "Living room" }) { type name } }',
      ).expect(200);
      expect(registered.body.data.registerDevice).toEqual({
        type: 'SMART_TV',
        name: 'Living room',
      });
      const put = entitlement.calls.find((c) => c.method === 'PUT');
      expect(put?.path).toBe(`/users/${USER_ID}/devices/tv-00000001`);

      const removed = await gql('mutation { removeDevice(deviceId: "tv-00000001") }').expect(200);
      expect(removed.body.data.removeDevice).toBe(true);
    });

    it('runs a playback session: heartbeat, telemetry, stop with the final position', async () => {
      const progress = `{ titleId: "${titleId(1)}", positionSec: 300, durationSec: 6000 }`;
      const beat = await gql(
        `mutation { playbackHeartbeat(sessionId: "session-1", input: ${progress}) { heartbeatIntervalSec } }`,
      ).expect(200);
      expect(beat.body.data.playbackHeartbeat.heartbeatIntervalSec).toBe(30);

      const event = await gql(
        `mutation { reportPlaybackEvent(sessionId: "session-1", input: { type: BUFFERING, titleId: "${titleId(1)}", bufferingMs: 900 }) }`,
      ).expect(200);
      expect(event.body.data.reportPlaybackEvent).toBe(true);
      expect(playback.calls.find((c) => c.path.endsWith('/events'))?.body).toMatchObject({
        type: 'BUFFERING',
        bufferingMs: 900,
      });

      const stop = await gql(
        `mutation { stopPlayback(sessionId: "session-1", input: ${progress}) }`,
      ).expect(200);
      expect(stop.body.data.stopPlayback).toBe(true);
      const del = playback.calls.find((c) => c.method === 'DELETE');
      expect(del?.query.get('positionSec')).toBe('300');
    });

    it('rejects invalid playback input before calling the service', async () => {
      const res = await gql(
        'mutation { playbackHeartbeat(sessionId: "session-1", input: { titleId: "not-a-uuid", positionSec: -1 }) { expiresAt } }',
      );
      expect(res.body.errors[0].extensions.code).toBe('BAD_REQUEST');
      expect(playback.calls).toHaveLength(0);
    });

    it('builds continue watching, skipping titles the catalog no longer returns', async () => {
      const res = await gql(
        '{ continueWatching(first: 5) { positionSec progress title { slug } } }',
      ).expect(200);
      expect(res.body.data.continueWatching).toEqual([
        { positionSec: 1500, progress: 0.25, title: { slug: 'title-1' } },
        { positionSec: 120, progress: 0.02, title: { slug: 'title-3' } },
      ]);
    });
  });

  describe('ops (editors and admins)', () => {
    let editorToken: string;
    beforeAll(async () => {
      editorToken = await signToken(signingKey, {
        preferred_username: 'editor',
        groups: ['/viewer', '/editor'],
      });
    });
    const asEditor = (query: string, variables?: object) => gql(query, variables, editorToken);

    it('is closed to viewers', async () => {
      const res = await gql('{ aiUsage { totalCostUsd } }').expect(200);
      expect(res.body.errors[0].extensions.code).toBe('FORBIDDEN');
      expect(ai.calls).toHaveLength(0);
    });

    it('reports playback analytics from the catalog', async () => {
      const res = await asEditor(`{
        topPlaybackErrors(days: 7, first: 3) { totalErrors items { code count previousCount titles { name count } } }
        titleAnalytics(titleId: "${titleId(1)}", days: 500) { name totals { errorRate } daily { date starts } }
      }`).expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.topPlaybackErrors.items[0]).toEqual({
        code: 'MANIFEST_TIMEOUT',
        count: 30,
        previousCount: 5,
        titles: [{ name: 'Title 1', count: 20 }],
      });
      expect(res.body.data.titleAnalytics.totals.errorRate).toBe(0.02);
      const analyticsCall = catalog.calls.find((c) => c.path.startsWith('/analytics/titles/'));
      expect(analyticsCall?.query.get('days')).toBe('90'); // clamped
    });

    it('reports AI usage, cache savings and guardrail events', async () => {
      const res = await asEditor(
        '{ aiUsage(days: 1) { cacheHitRate totalSavedUsd rows { agent cacheHits } guardrails { rule events } } }',
      ).expect(200);
      expect(res.body.data.aiUsage).toEqual({
        cacheHitRate: 0.25,
        totalSavedUsd: 0.002,
        rows: [{ agent: 'copilot_analytics', cacheHits: 1 }],
        guardrails: [{ rule: 'ignore_instructions', events: 2 }],
      });
    });

    it('asks the copilot and maps citations and tool calls', async () => {
      const res = await asEditor(
        `mutation($input: AskCopilotInput!) { askCopilot(input: $input) {
          threadId agent answer blocked citations { kind id } toolCalls { tool argsJson } pendingActions { tool }
        } }`,
        { input: { message: 'Top errors?' } },
      ).expect(200);
      expect(res.body.data.askCopilot).toMatchObject({
        threadId: THREAD_ID,
        agent: 'analytics',
        citations: [
          { kind: 'TITLE', id: titleId(1) },
          { kind: 'GUIDELINE', id: 'maturity-ratings#2' },
        ],
        toolCalls: [{ tool: 'get_top_errors', argsJson: '{"days":3}' }],
      });
      expect(ai.calls[0]?.body).toEqual({ message: 'Top errors?', stream: false });
      const principal = await createInternalTokenVerifier(SECRET)(
        String(ai.calls[0]?.headers[INTERNAL_TOKEN_HEADER]),
      );
      expect(principal.roles).toContain('editor');
    });

    it('confirms actions and lists conversations', async () => {
      const confirmed = await asEditor(
        `mutation { confirmCopilotAction(threadId: "${THREAD_ID}", approved: true) { answer } }`,
      ).expect(200);
      expect(confirmed.body.data.confirmCopilotAction.answer).toContain('MANIFEST_TIMEOUT');
      expect(ai.calls[0]?.body).toEqual({ approved: true, stream: false });

      const threads = await asEditor(`{
        copilotThreads { id title }
        copilotThread(id: "${THREAD_ID}") { messages { role content } pendingActions { tool argsJson } }
      }`).expect(200);
      expect(threads.body.data.copilotThreads).toEqual([{ id: THREAD_ID, title: 'Top errors' }]);
      expect(threads.body.data.copilotThread.pendingActions).toEqual([
        { tool: 'update_title_tags', argsJson: '{"add":["heist"]}' },
      ]);
    });

    it('starts an upload, lists the pipeline and the review queue', async () => {
      const res = await asEditor(
        `mutation($input: StartUploadInput!) {
          startUpload(input: $input) { titleId uploadUrl method headers { name value } }
        }`,
        {
          input: {
            type: 'MOVIE',
            name: 'New Film',
            description: 'A brief that is long enough to send.',
            fileName: 'cut.mp4',
            contentType: 'video/mp4',
            sizeBytes: 1024,
          },
        },
      ).expect(200);
      expect(res.body.data.startUpload).toEqual({
        titleId: titleId(90),
        uploadUrl: 'http://s3.test/put',
        method: 'PUT',
        headers: [
          { name: 'content-type', value: 'video/mp4' },
          { name: 'x-amz-meta-uploaded-by', value: USER_ID },
        ],
      });
      expect(workflow.calls[0]?.body).toMatchObject({ name: 'New Film', sizeBytes: 1024 });
      expect(workflow.calls[0]?.headers['x-internal-token']).toBeDefined();

      const lists = await asEditor(`{
        pipelineTitles { id status updatedAt }
        reviewQueue { taskKey titleName revision moderationResult flagCount highestSeverity }
      }`).expect(200);
      expect(lists.body.data.pipelineTitles).toEqual([
        { id: titleId(91), status: 'DRAFT', updatedAt: '2026-12-13T11:00:00Z' },
        { id: titleId(90), status: 'IN_REVIEW', updatedAt: '2026-12-13T10:00:00Z' },
      ]);
      expect(lists.body.data.reviewQueue).toEqual([
        {
          taskKey: '2251799813685400',
          titleName: 'New Film',
          revision: 0,
          moderationResult: 'NEEDS_ATTENTION',
          flagCount: 1,
          highestSeverity: null,
        },
      ]);
    });

    it('shows a review and passes the decision through', async () => {
      const res = await asEditor(`{
        review(taskKey: "2251799813685400") {
          revision maxRevisions confidence previousNotes
          current { status maturityRating releaseYear }
          proposal { genres }
          flags { code severity }
        }
      }`).expect(200);
      expect(res.body.data.review).toEqual({
        revision: 0,
        maxRevisions: 2,
        confidence: 0.9,
        previousNotes: null,
        current: { status: 'IN_REVIEW', maturityRating: 'UA13', releaseYear: null },
        proposal: { genres: ['Thriller'] },
        flags: [{ code: 'VIOLENCE', severity: 'MEDIUM' }],
      });

      const decided = await asEditor(
        `mutation($input: DecideReviewInput!) { decideReview(input: $input) { taskKey decision } }`,
        {
          input: {
            taskKey: '2251799813685400',
            decision: 'APPROVE',
            metadata: { genres: ['Crime'] },
          },
        },
      ).expect(200);
      expect(decided.body.data.decideReview).toEqual({
        taskKey: '2251799813685400',
        decision: 'APPROVE',
      });
      const call = workflow.calls.find((c) => c.path.endsWith('/decision'));
      expect(call?.body).toEqual({ decision: 'APPROVE', metadata: { genres: ['Crime'] } });

      const missing = await asEditor('{ review(taskKey: "1") { taskKey } }').expect(200);
      expect(missing.body.errors[0].extensions.code).toBe('REVIEW_NOT_FOUND');
    });

    it('enriches and moderates titles', async () => {
      const res = await asEditor(`mutation {
        enrichTitle(titleId: "${titleId(1)}") { tags maturityRating checksJson citations }
        moderateTitle(titleId: "${titleId(1)}") { verdict modelChecked issues { rule severity } }
      }`).expect(200);
      expect(res.body.data.enrichTitle).toEqual({
        tags: ['heist', 'city'],
        maturityRating: 'UA13',
        checksJson: '{"attempts":1}',
        citations: ['metadata-style#1'],
      });
      expect(res.body.data.moderateTitle).toEqual({
        verdict: 'REVIEW',
        modelChecked: false,
        issues: [{ rule: 'rating_check_2', severity: 'REVIEW' }],
      });
    });

    describe('streaming (REST + SSE)', () => {
      const post = (path: string, body: object, bearer = editorToken) =>
        request(app.getHttpServer()).post(path).set('authorization', `Bearer ${bearer}`).send(body);

      it('streams the AI service events through unchanged', async () => {
        const res = await post('/copilot/stream', { message: 'Top errors?' }).expect(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        expect(res.text).toBe(SSE_BODY);
        expect(ai.calls[0]?.body).toEqual({ message: 'Top errors?', stream: true });
      });

      it('streams the rest of a run after a confirmation', async () => {
        const res = await post(`/copilot/threads/${THREAD_ID}/confirm`, { approved: false }).expect(
          200,
        );
        expect(res.text).toBe(SSE_BODY);
        expect(ai.calls[0]?.body).toEqual({ approved: false, stream: true });
      });

      it('checks role and input before calling the AI service', async () => {
        await post('/copilot/stream', { message: 'hi' }, token).expect(403);
        await post('/copilot/stream', { message: '' }).expect(400);
        await post('/copilot/threads/not-a-uuid/confirm', { approved: true }).expect(400);
        expect(ai.calls).toHaveLength(0);
      });

      it('passes an error from the AI service through as JSON', async () => {
        const res = await post('/copilot/stream', { message: 'busy' }).expect(409);
        expect(res.body.code).toBe('CONFIRMATION_PENDING');
      });
    });
  });

  describe('errors', () => {
    const START =
      'mutation($id: ID!) { startPlayback(titleId: $id, deviceId: "web-00000001") { sessionId manifestUrl } }';

    it('starts playback', async () => {
      const res = await gql(START, { id: titleId(1) }).expect(200);
      expect(res.body.data.startPlayback).toEqual({
        sessionId: 'session-1',
        manifestUrl: 'https://streams.test/main.m3u8',
      });
    });

    it('passes a domain error code and its details through to the client', async () => {
      const details = { plan: 'BASIC', maxStreams: 2, activeStreams: [] };
      playback.handler = () => ({
        status: 409,
        body: {
          statusCode: 409,
          code: 'CONCURRENCY_LIMIT_REACHED',
          message: 'Your BASIC plan allows 2 stream(s) at a time',
          details,
        },
      });
      try {
        const res = await gql(START, { id: titleId(1) }).expect(200);
        expect(res.body.errors[0].message).toBe('Your BASIC plan allows 2 stream(s) at a time');
        expect(res.body.errors[0].extensions).toEqual({
          code: 'CONCURRENCY_LIMIT_REACHED',
          statusCode: 409,
          details,
        });
      } finally {
        playback.handler = playbackHandler;
      }
    });

    it('hides the internals of a failing service behind BAD_GATEWAY', async () => {
      playback.handler = () => ({ status: 500, body: { message: 'secret stack trace' } });
      try {
        const res = await gql(START, { id: titleId(1) }).expect(200);
        expect(res.body.errors[0].extensions.code).toBe('BAD_GATEWAY');
        expect(JSON.stringify(res.body)).not.toContain('secret stack trace');
        // Starting a session is not idempotent, so it is never retried.
        expect(playback.calls).toHaveLength(1);
      } finally {
        playback.handler = playbackHandler;
      }
    });
  });

  describe('query limits', () => {
    it('rejects queries nested deeper than the limit, following fragments', async () => {
      const res = await gql(`
        query { home(device: WEB) { items { edges { node { ...Deep } } } } }
        fragment Deep on Title { series { series { series { id } } } }
      `).expect(400);
      expect(res.body.errors[0].extensions.code).toBe('QUERY_TOO_DEEP');
      expect(catalog.calls).toHaveLength(0);
    });

    it('rejects queries that would cost too much before resolving anything', async () => {
      // ~10 rails x 20 items x 20 episodes each: far over the test limit of 3000.
      const res = await gql(
        '{ home(device: WEB) { items(first: 20) { edges { node { episodes { id name slug genres } } } } } }',
      );
      expect(res.body.errors[0].extensions.code).toBe('QUERY_TOO_COMPLEX');
      expect(catalog.calls).toHaveLength(0);
    });
  });
});
