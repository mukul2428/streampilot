import 'reflect-metadata';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LocalstackContainer, type StartedLocalStackContainer } from '@testcontainers/localstack';
import { signInternalToken, type Principal } from '@streampilot/auth';
import { configureApp } from '@streampilot/nest-kit';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { type EntitlementEnv } from '../src/env';
import { createDocumentClient, EntitlementRepository, SlotTakenError } from '../src/repository';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const TABLE = 'entitlements-test';

const TITLE_A = '0b7c1a52-1111-4111-8111-000000000001';
const TITLE_B = '0b7c1a52-1111-4111-8111-000000000002';

let counter = 0;
/** A fresh user per test keeps tests independent within one table. */
function newUser(roles: Principal['roles'] = ['viewer']): Principal {
  counter += 1;
  return { userId: `user-${counter}-${Date.now()}`, username: `user${counter}`, roles };
}

describe('entitlement service (DynamoDB via LocalStack)', () => {
  let container: StartedLocalStackContainer;
  let app: INestApplication;
  let repository: EntitlementRepository;
  const admin: Principal = {
    userId: 'admin-1',
    username: 'admin',
    roles: ['viewer', 'editor', 'admin'],
  };

  const as = async (principal: Principal) => {
    const token = await signInternalToken(principal, { secret: SECRET });
    const server = app.getHttpServer();
    return {
      get: (path: string) => request(server).get(path).set('x-internal-token', token),
      post: (path: string, body?: object) =>
        request(server).post(path).set('x-internal-token', token).send(body),
      put: (path: string, body?: object) =>
        request(server).put(path).set('x-internal-token', token).send(body),
      delete: (path: string) => request(server).delete(path).set('x-internal-token', token),
    };
  };

  async function withPlan(plan: 'FREE' | 'BASIC' | 'PREMIUM', principal = newUser()) {
    await (await as(admin)).put(`/users/${principal.userId}/plan`, { plan }).expect(200);
    return principal;
  }

  /** Register a device; asserts the status when one is given. */
  async function register(principal: Principal, deviceId: string, expectedStatus?: number) {
    const call = (await as(principal)).put(`/users/${principal.userId}/devices/${deviceId}`, {
      deviceType: 'WEB',
      name: `Browser ${deviceId}`,
    });
    return expectedStatus === undefined ? call : call.expect(expectedStatus);
  }

  beforeAll(async () => {
    container = await new LocalstackContainer('localstack/localstack:4.14')
      .withEnvironment({ SERVICES: 'dynamodb' })
      .start();
    const endpoint = container.getConnectionUri();
    process.env.AWS_ACCESS_KEY_ID = 'test';
    process.env.AWS_SECRET_ACCESS_KEY = 'test';

    // Same table shape as docker/localstack/init/ready.d/01-bootstrap.sh.
    await new DynamoDBClient({ region: 'us-east-1', endpoint }).send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'PK', AttributeType: 'S' },
          { AttributeName: 'SK', AttributeType: 'S' },
          { AttributeName: 'GSI1PK', AttributeType: 'S' },
          { AttributeName: 'GSI1SK', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'GSI1',
            KeySchema: [
              { AttributeName: 'GSI1PK', KeyType: 'HASH' },
              { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    );

    const env: EntitlementEnv = {
      NODE_ENV: 'test',
      SERVICE_NAME: 'entitlement',
      PORT: 0,
      LOG_LEVEL: 'silent',
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: endpoint,
      INTERNAL_TOKEN_SECRET: SECRET,
      ENTITLEMENT_TABLE: TABLE,
      DEFAULT_PLAN: 'FREE',
      SESSION_TTL_SEC: 90,
      HEARTBEAT_INTERVAL_SEC: 30,
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forEnv(env)],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, { title: 'entitlement', description: 'test', docs: false });
    await app.init();
    repository = new EntitlementRepository(
      createDocumentClient({ region: 'us-east-1', endpoint }),
      TABLE,
    );
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  describe('profiles and access control', () => {
    it('creates a FREE profile on first sight', async () => {
      const user = newUser();
      const response = await (await as(user)).get(`/users/${user.userId}/profile`).expect(200);
      expect(response.body).toEqual({
        userId: user.userId,
        plan: 'FREE',
        country: 'IN',
        maxStreams: 1,
        maxDevices: 5,
        deviceCount: 0,
      });
    });

    it('keeps users out of each other’s data; admins may read anyone', async () => {
      const alice = newUser();
      const bob = newUser();
      await (await as(bob)).get(`/users/${alice.userId}/devices`).expect(403);
      await (await as(admin)).get(`/users/${alice.userId}/devices`).expect(200, []);
      await (
        await as(bob)
      )
        .post('/check', { userId: alice.userId, titleIds: [TITLE_A] })
        .expect(403);
    });

    it('lets only admins change plans', async () => {
      const user = newUser();
      await (await as(user)).put(`/users/${user.userId}/plan`, { plan: 'PREMIUM' }).expect(403);
      const premium = await withPlan('PREMIUM', user);
      const profile = await (await as(premium)).get(`/users/${premium.userId}/profile`).expect(200);
      expect(profile.body).toMatchObject({ plan: 'PREMIUM', maxStreams: 4 });
    });
  });

  describe('check', () => {
    it('answers for a batch of titles', async () => {
      const user = newUser();
      await (
        await as(admin)
      )
        .post(`/users/${user.userId}/grants`, {
          titleId: TITLE_A,
          grantType: 'PROMO',
          validFrom: '2026-01-01T00:00:00Z',
        })
        .expect(201);

      const response = await (
        await as(user)
      )
        .post('/check', { userId: user.userId, titleIds: [TITLE_A, TITLE_B] })
        .expect(200);
      expect(response.body).toEqual({
        plan: 'FREE',
        results: [
          { titleId: TITLE_A, entitled: true, reason: 'GRANT' },
          { titleId: TITLE_B, entitled: false, reason: 'UPGRADE_REQUIRED' },
        ],
      });
    });

    it('checks the device when asked', async () => {
      const user = await withPlan('BASIC');
      const response = await (
        await as(user)
      )
        .post('/check', { userId: user.userId, titleIds: [TITLE_A], deviceId: 'unknown-device' })
        .expect(200);
      expect(response.body.results[0]).toMatchObject({
        entitled: false,
        reason: 'DEVICE_NOT_REGISTERED',
      });
    });
  });

  describe('devices', () => {
    it('registers idempotently, up to five', async () => {
      const user = newUser();
      await register(user, 'device-01', 201);
      await register(user, 'device-01', 200);
      for (const id of ['device-02', 'device-03', 'device-04', 'device-05']) {
        await register(user, id, 201);
      }
      const sixth = await register(user, 'device-06', 409);
      expect(sixth.body).toMatchObject({
        code: 'DEVICE_LIMIT_REACHED',
        details: { maxDevices: 5 },
      });

      const devices = await (await as(user)).get(`/users/${user.userId}/devices`).expect(200);
      expect(devices.body).toHaveLength(5);
      const profile = await (await as(user)).get(`/users/${user.userId}/profile`).expect(200);
      expect(profile.body.deviceCount).toBe(5);

      // Removing one frees a place.
      await (await as(user)).delete(`/users/${user.userId}/devices/device-03`).expect(204);
      await (await as(user)).delete(`/users/${user.userId}/devices/device-03`).expect(404);
      await register(user, 'device-06', 201);
    });

    it('holds the device limit under concurrent registrations', async () => {
      const user = newUser();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) => register(user, `race-device-${index}`)),
      );
      const statuses = results.map((result) => result.status).sort();
      expect(statuses.filter((status) => status === 201)).toHaveLength(5);
      expect(statuses.filter((status) => status === 409)).toHaveLength(3);
    });

    it('refuses a device that belongs to someone else', async () => {
      const owner = newUser();
      const other = newUser();
      await register(owner, 'shared-device', 201);
      const response = await register(other, 'shared-device', 409);
      expect(response.body.code).toBe('DEVICE_REGISTERED_TO_ANOTHER_USER');
    });

    it('validates device ids', async () => {
      const user = newUser();
      await register(user, 'bad id!', 400);
    });
  });

  describe('stream sessions', () => {
    it('enforces the plan’s concurrent-stream limit', async () => {
      const user = await withPlan('BASIC');
      const api = await as(user);
      for (const id of ['tv-00001', 'phone-001', 'laptop-01']) await register(user, id, 201);

      const first = await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_A, deviceId: 'tv-00001' })
        .expect(201);
      expect(first.body).toMatchObject({
        titleId: TITLE_A,
        deviceId: 'tv-00001',
        heartbeatIntervalSec: 30,
      });
      await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_A, deviceId: 'phone-001' })
        .expect(201);

      const third = await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_B, deviceId: 'laptop-01' })
        .expect(409);
      expect(third.body).toMatchObject({
        code: 'CONCURRENCY_LIMIT_REACHED',
        details: { plan: 'BASIC', maxStreams: 2 },
      });
      expect(
        third.body.details.activeStreams.map((s: { deviceName: string }) => s.deviceName).sort(),
      ).toEqual(['Browser phone-001', 'Browser tv-00001']);

      // The TV switching titles keeps its own slot: still two streams.
      const switched = await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_B, deviceId: 'tv-00001' })
        .expect(201);
      const live = await api.get(`/users/${user.userId}/sessions`).expect(200);
      expect(live.body).toHaveLength(2);

      // Heartbeats keep a session; releasing frees the slot for another device.
      await api
        .post(`/users/${user.userId}/sessions/${switched.body.sessionId}/heartbeat`)
        .expect(200);
      await api.delete(`/users/${user.userId}/sessions/${switched.body.sessionId}`).expect(204);
      await api.delete(`/users/${user.userId}/sessions/${switched.body.sessionId}`).expect(204);
      const gone = await api
        .post(`/users/${user.userId}/sessions/${switched.body.sessionId}/heartbeat`)
        .expect(410);
      expect(gone.body.code).toBe('SESSION_EXPIRED');
      await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_B, deviceId: 'laptop-01' })
        .expect(201);
    });

    it('lets exactly maxStreams of many simultaneous starts win', async () => {
      const user = await withPlan('BASIC');
      const devices = ['race-01-a', 'race-02-b', 'race-03-c', 'race-04-d', 'race-05-e'];
      for (const id of devices) await register(user, id, 201);
      const api = await as(user);

      const results = await Promise.all(
        devices.map((deviceId) =>
          api.post(`/users/${user.userId}/sessions`, { titleId: TITLE_A, deviceId }),
        ),
      );
      expect(results.filter((result) => result.status === 201)).toHaveLength(2);
      expect(results.filter((result) => result.status === 409)).toHaveLength(3);
    });

    it('refuses unregistered devices and titles outside the plan', async () => {
      const free = newUser();
      await register(free, 'free-device', 201);
      const notEntitled = await (
        await as(free)
      )
        .post(`/users/${free.userId}/sessions`, { titleId: TITLE_A, deviceId: 'free-device' })
        .expect(403);
      expect(notEntitled.body).toMatchObject({ code: 'NOT_ENTITLED', details: { plan: 'FREE' } });

      const basic = await withPlan('BASIC');
      const unregistered = await (
        await as(basic)
      )
        .post(`/users/${basic.userId}/sessions`, { titleId: TITLE_A, deviceId: 'never-registered' })
        .expect(403);
      expect(unregistered.body.code).toBe('DEVICE_NOT_REGISTERED');
    });

    it('stops a removed device’s stream', async () => {
      const user = await withPlan('BASIC');
      await register(user, 'old-tv-01', 201);
      const api = await as(user);
      await api
        .post(`/users/${user.userId}/sessions`, { titleId: TITLE_A, deviceId: 'old-tv-01' })
        .expect(201);
      await api.delete(`/users/${user.userId}/devices/old-tv-01`).expect(204);
      await api.get(`/users/${user.userId}/sessions`).expect(200, []);
    });

    it('reclaims an expired slot (no heartbeat), but not a live one', async () => {
      const user = newUser();
      const session = { titleId: TITLE_A, deviceId: 'device-x' };
      await repository.claimSlot(user.userId, 0, session, 30, 1_000);
      await expect(repository.claimSlot(user.userId, 0, session, 30, 1_010)).rejects.toThrow(
        SlotTakenError,
      );
      // 30s later with no heartbeat, the slot is free again.
      await expect(repository.claimSlot(user.userId, 0, session, 30, 1_031)).resolves.toMatchObject(
        { slot: 0 },
      );
    });
  });
});
