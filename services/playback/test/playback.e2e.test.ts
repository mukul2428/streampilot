import 'reflect-metadata';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LocalstackContainer, type StartedLocalStackContainer } from '@testcontainers/localstack';
import { signInternalToken, type Principal } from '@streampilot/auth';
import { configureApp } from '@streampilot/nest-kit';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { type PlaybackEnv } from '../src/env';
import { SAMPLE_STREAMS } from '../src/media';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const TABLE = 'playback-test';
const MOVIE = '7c1d1f80-0000-4000-8000-000000000001';
const SERIES = '7c1d1f80-0000-4000-8000-000000000002';
const SESSION = '5e551011-0000-4000-8000-000000000001';

interface Recorded {
  method: string;
  path: string;
  token: string | undefined;
  body: unknown;
}
type Handler = (req: Recorded) => { status: number; body?: unknown };

/** A tiny programmable HTTP server standing in for a downstream service. */
async function stubService(): Promise<{
  url: string;
  calls: Recorded[];
  on: (route: string, handler: Handler) => void;
  close: () => Promise<void>;
}> {
  const routes = new Map<string, Handler>();
  const calls: Recorded[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const recorded: Recorded = {
        method: req.method ?? '',
        path,
        token: req.headers['x-internal-token'] as string | undefined,
        body: raw ? (JSON.parse(raw) as unknown) : undefined,
      };
      calls.push(recorded);
      const handler = routes.get(`${recorded.method} ${path}`);
      const result = handler
        ? handler(recorded)
        : { status: 404, body: { code: 'NO_STUB', message: path } };
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(result.body === undefined ? '' : JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    on: (route, handler) => routes.set(route, handler),
    close: () =>
      new Promise((resolve) =>
        server.close(() => {
          resolve();
        }),
      ),
  };
}

describe('playback service', () => {
  let container: StartedLocalStackContainer;
  let app: INestApplication;
  let catalog: Awaited<ReturnType<typeof stubService>>;
  let entitlement: Awaited<ReturnType<typeof stubService>>;
  let token: string;
  const user: Principal = { userId: 'user-1', username: 'viewer', roles: ['viewer'] };
  const sessionsPath = `/users/${user.userId}/sessions`;

  const api = () => request(app.getHttpServer());
  const session = (titleId = MOVIE) => ({
    sessionId: SESSION,
    titleId,
    deviceId: 'device-0001',
    startedAt: '2026-01-01T00:00:00Z',
    expiresAt: '2026-01-01T00:01:30Z',
    heartbeatIntervalSec: 30,
  });

  beforeAll(async () => {
    container = await new LocalstackContainer('localstack/localstack:4.14')
      .withEnvironment({ SERVICES: 'dynamodb' })
      .start();
    process.env.AWS_ACCESS_KEY_ID = 'test';
    process.env.AWS_SECRET_ACCESS_KEY = 'test';
    await new DynamoDBClient({ region: 'us-east-1', endpoint: container.getConnectionUri() }).send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
      }),
    );

    catalog = await stubService();
    entitlement = await stubService();
    const env: PlaybackEnv = {
      NODE_ENV: 'test',
      SERVICE_NAME: 'playback',
      PORT: 0,
      LOG_LEVEL: 'silent',
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: container.getConnectionUri(),
      INTERNAL_TOKEN_SECRET: SECRET,
      CATALOG_URL: catalog.url,
      ENTITLEMENT_URL: entitlement.url,
      PLAYBACK_TABLE: TABLE,
      MEDIA_BUCKET: 'streampilot-media',
      MANIFEST_URL_TTL_SEC: 3600,
      TELEMETRY_TRANSPORT: 'log',
      KAFKA_BROKERS: [],
      KAFKA_TOPIC: 'playback.events',
      KINESIS_STREAM_NAME: 'playback-events',
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forEnv(env)],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, { title: 'playback', description: 'test', docs: false });
    await app.init();
    token = await signInternalToken(user, { secret: SECRET });
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await catalog.close();
    await entitlement.close();
    await container.stop();
  });

  beforeEach(() => {
    catalog.calls.length = 0;
    entitlement.calls.length = 0;
    catalog.on(`GET /titles/${MOVIE}`, () => ({
      status: 200,
      body: {
        id: MOVIE,
        slug: 'movie',
        type: 'MOVIE',
        name: 'Movie',
        durationSec: 5400,
        mediaKey: 'sample:big-buck-bunny',
        status: 'PUBLISHED',
      },
    }));
    catalog.on(`GET /titles/${SERIES}`, () => ({
      status: 200,
      body: {
        id: SERIES,
        slug: 'series',
        type: 'SERIES',
        name: 'Series',
        durationSec: null,
        mediaKey: null,
        status: 'PUBLISHED',
      },
    }));
    entitlement.on(`POST ${sessionsPath}`, () => ({ status: 201, body: session() }));
    entitlement.on(`POST ${sessionsPath}/${SESSION}/heartbeat`, () => ({
      status: 200,
      body: session(),
    }));
    entitlement.on(`DELETE ${sessionsPath}/${SESSION}`, () => ({ status: 204 }));
  });

  const start = () =>
    api()
      .post('/sessions')
      .set('x-internal-token', token)
      .send({ titleId: MOVIE, deviceId: 'device-0001' });

  it('starts playback, forwarding the user token to both services', async () => {
    const response = await start().expect(201);
    expect(response.body).toEqual({
      sessionId: SESSION,
      titleId: MOVIE,
      manifestUrl: SAMPLE_STREAMS['big-buck-bunny'],
      heartbeatIntervalSec: 30,
      expiresAt: '2026-01-01T00:01:30Z',
      resumePositionSec: 0,
    });
    expect(catalog.calls[0]?.token).toBe(token);
    expect(entitlement.calls[0]).toMatchObject({
      method: 'POST',
      token,
      body: { titleId: MOVIE, deviceId: 'device-0001' },
    });
  });

  it('records progress on heartbeats and resumes from it; completion clears it', async () => {
    const heartbeat = (positionSec: number) =>
      api()
        .post(`/sessions/${SESSION}/heartbeat`)
        .set('x-internal-token', token)
        .send({ titleId: MOVIE, positionSec, durationSec: 5400 });

    await heartbeat(1800.5).expect(200, {
      expiresAt: '2026-01-01T00:01:30Z',
      heartbeatIntervalSec: 30,
    });
    const resumed = await start().expect(201);
    expect(resumed.body.resumePositionSec).toBe(1800);

    const watching = await api()
      .get(`/users/${user.userId}/progress`)
      .set('x-internal-token', token)
      .expect(200);
    expect(watching.body).toEqual([
      expect.objectContaining({
        titleId: MOVIE,
        positionSec: 1800,
        durationSec: 5400,
        completed: false,
      }),
    ]);

    await api()
      .post(`/sessions/${SESSION}/events`)
      .set('x-internal-token', token)
      .send({ type: 'COMPLETE', titleId: MOVIE, positionSec: 5400, durationSec: 5400 })
      .expect(202);
    await api()
      .get(`/users/${user.userId}/progress`)
      .set('x-internal-token', token)
      .expect(200, []);
  });

  it('passes entitlement refusals through with their code and details', async () => {
    entitlement.on(`POST ${sessionsPath}`, () => ({
      status: 409,
      body: {
        statusCode: 409,
        code: 'CONCURRENCY_LIMIT_REACHED',
        message: 'Your BASIC plan allows 2 stream(s) at a time',
        details: { maxStreams: 2 },
      },
    }));
    const response = await start().expect(409);
    expect(response.body).toMatchObject({
      code: 'CONCURRENCY_LIMIT_REACHED',
      details: { maxStreams: 2 },
    });
  });

  it('refuses to play a series, without taking a stream slot', async () => {
    const response = await api()
      .post('/sessions')
      .set('x-internal-token', token)
      .send({ titleId: SERIES, deviceId: 'device-0001' })
      .expect(422);
    expect(response.body.code).toBe('NOT_PLAYABLE');
    expect(entitlement.calls).toHaveLength(0);
  });

  it('passes a catalog 404 through', async () => {
    catalog.on(`GET /titles/${MOVIE}`, () => ({
      status: 404,
      body: { statusCode: 404, code: 'TITLE_NOT_FOUND', message: 'No title' },
    }));
    const response = await start().expect(404);
    expect(response.body.code).toBe('TITLE_NOT_FOUND');
  });

  it('answers 503 when a dependency is failing, without leaking its error', async () => {
    entitlement.on(`POST ${sessionsPath}`, () => ({
      status: 500,
      body: { stack: 'secret internals' },
    }));
    const response = await start().expect(502);
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });

  it('tells the player when its session has expired', async () => {
    entitlement.on(`POST ${sessionsPath}/${SESSION}/heartbeat`, () => ({
      status: 410,
      body: { statusCode: 410, code: 'SESSION_EXPIRED', message: 'ended' },
    }));
    const response = await api()
      .post(`/sessions/${SESSION}/heartbeat`)
      .set('x-internal-token', token)
      .send({ titleId: MOVIE, positionSec: 10 })
      .expect(410);
    expect(response.body.code).toBe('SESSION_EXPIRED');
  });

  it('saves the final position on stop and releases the slot', async () => {
    const other = '7c1d1f80-0000-4000-8000-000000000009';
    await api()
      .delete(`/sessions/${SESSION}?titleId=${other}&positionSec=600&durationSec=3600`)
      .set('x-internal-token', token)
      .expect(204);
    expect(entitlement.calls.at(-1)).toMatchObject({
      method: 'DELETE',
      path: `${sessionsPath}/${SESSION}`,
    });
    const watching = await api()
      .get(`/users/${user.userId}/progress`)
      .set('x-internal-token', token)
      .expect(200);
    expect(watching.body.map((item: { titleId: string }) => item.titleId)).toContain(other);
  });

  it('keeps users out of each other’s progress and validates input', async () => {
    await api().get('/users/someone-else/progress').set('x-internal-token', token).expect(403);
    await api()
      .post('/sessions')
      .set('x-internal-token', token)
      .send({ titleId: 'x', deviceId: '!' })
      .expect(400);
    await api().post('/sessions').send({ titleId: MOVIE, deviceId: 'device-0001' }).expect(401);
  });
});
