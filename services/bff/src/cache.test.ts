import { type Redis } from 'ioredis';
import { ResponseCache } from './cache';
import { sizedImageUrl } from './devices';

/** In-memory stand-in for the three Redis commands the cache uses; can be "taken down". */
class FakeRedis {
  readonly store = new Map<string, string>();
  readonly ttls = new Map<string, number>();
  down = false;

  get(key: string) {
    return this.down
      ? Promise.reject(new Error('down'))
      : Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string, _mode: 'EX', ttl: number) {
    if (this.down) return Promise.reject(new Error('down'));
    this.store.set(key, value);
    this.ttls.set(key, ttl);
    return Promise.resolve('OK');
  }

  del(...keys: string[]) {
    if (this.down) return Promise.reject(new Error('down'));
    for (const key of keys) this.store.delete(key);
    return Promise.resolve(keys.length);
  }
}

describe('ResponseCache', () => {
  let redis: FakeRedis;
  let cache: ResponseCache;

  beforeEach(() => {
    redis = new FakeRedis();
    cache = new ResponseCache(redis as unknown as Redis);
  });

  it('loads once, then serves from the cache with the given TTL', async () => {
    const load = jest.fn().mockResolvedValue({ a: 1 });
    expect(await cache.getOrLoad('k', 60, load)).toEqual({ a: 1 });
    expect(await cache.getOrLoad('k', 60, load)).toEqual({ a: 1 });
    expect(load).toHaveBeenCalledTimes(1);
    expect(redis.ttls.get('k')).toBe(60);
  });

  it('does not store values that fail the cacheable check', async () => {
    const load = jest.fn().mockResolvedValue({ status: 'DRAFT' });
    const published = (value: { status: string }) => value.status === 'PUBLISHED';
    await cache.getOrLoad('k', 60, load, published);
    await cache.getOrLoad('k', 60, load, published);
    expect(load).toHaveBeenCalledTimes(2);
    expect(redis.store.size).toBe(0);
  });

  it('bypasses the cache when the TTL is 0', async () => {
    const load = jest.fn().mockResolvedValue(1);
    await cache.getOrLoad('k', 0, load);
    expect(redis.store.size).toBe(0);
  });

  it('falls through to the origin when Redis is down', async () => {
    redis.down = true;
    const load = jest.fn().mockResolvedValue('fresh');
    await expect(cache.getOrLoad('k', 60, load)).resolves.toBe('fresh');
    await expect(cache.invalidate('k')).resolves.toBeUndefined();
  });

  it('invalidates keys', async () => {
    await cache.getOrLoad('k', 60, () => Promise.resolve(1));
    await cache.invalidate('k');
    expect(redis.store.has('k')).toBe(false);
  });
});

describe('sizedImageUrl', () => {
  it('rewrites the size in a picsum path', () => {
    expect(sizedImageUrl('https://picsum.photos/seed/x-poster/600/900', 200, 300)).toBe(
      'https://picsum.photos/seed/x-poster/200/300',
    );
  });

  it('adds w and h for other image hosts', () => {
    expect(sizedImageUrl('https://img.example.com/a.jpg?v=2', 200, 300)).toBe(
      'https://img.example.com/a.jpg?v=2&w=200&h=300',
    );
  });
});
