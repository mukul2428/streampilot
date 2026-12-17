import 'reflect-metadata';
import request from 'supertest';
import { startBff, type Bff } from './support';

/**
 * The per-user rate limit (services/bff/src/rate-limit.ts): a token bucket in Redis. Here a
 * user may send 3 requests at once, then 2 a second.
 */

const ME = '{ me { id } }';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';

describe('BFF rate limit', () => {
  let bff: Bff;

  beforeAll(async () => {
    bff = await startBff({ RATE_LIMIT_USER_PER_SEC: '2', RATE_LIMIT_USER_BURST: '3' });
  });

  afterAll(async () => {
    await bff.close();
  });

  beforeEach(async () => {
    await bff.admin.flushall();
  });

  it('allows the burst, then refuses with RATE_LIMITED and Retry-After', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await bff.gql(ME).expect(200);
      expect(res.body.errors).toBeUndefined();
    }

    const refused = await bff.gql(ME).expect(200);
    expect(refused.body.errors[0].extensions).toMatchObject({
      code: 'RATE_LIMITED',
      details: { retryAfterSec: 1 },
    });
    expect(refused.headers['retry-after']).toBe('1');
  });

  it('lets requests through again as the bucket refills', async () => {
    for (let i = 0; i < 3; i++) await bff.gql(ME).expect(200);
    expect((await bff.gql(ME)).body.errors?.[0].extensions.code).toBe('RATE_LIMITED');

    await new Promise((resolve) => setTimeout(resolve, 600)); // 2 a second: one token back
    expect((await bff.gql(ME)).body.errors).toBeUndefined();
  });

  it('keeps a separate bucket for each user', async () => {
    for (let i = 0; i < 4; i++) await bff.gql(ME);

    const other = await bff.signToken(bff.signingKey, { sub: OTHER_USER });
    const res = await bff.gql(ME, undefined, other).expect(200);
    expect(res.body.errors).toBeUndefined();
  });

  it('counts a GraphQL request once, however many root fields it has', async () => {
    await bff.gql('{ a: me { id } b: me { id } c: me { id } }').expect(200);
    const res = await bff.gql(ME).expect(200);
    expect(res.body.errors).toBeUndefined(); // 2 of 3 tokens left, not 0
  });

  it('never limits health checks', async () => {
    for (let i = 0; i < 10; i++) {
      await request(bff.app.getHttpServer()).get('/health/live').expect(200);
    }
  });

  it('lets requests through when Redis does not answer', async () => {
    for (let i = 0; i < 3; i++) await bff.gql(ME);
    await bff.admin.client('PAUSE', 1500, 'ALL');

    const res = await bff.gql(ME).expect(200);
    expect(res.body.errors).toBeUndefined();
  });
});
