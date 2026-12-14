import { Logger } from '@nestjs/common';
import { meter } from '@streampilot/logger/telemetry';
import { Redis } from 'ioredis';

export type CacheResult = 'hit' | 'miss' | 'error';

/**
 * `streampilot.cache.requests` by result and kind of key (home, title, similar): the hit
 * rate on the dashboard is hits / all. Errors mean Redis was unreachable and the origin
 * answered. Created lazily, after the service's OpenTelemetry SDK is installed.
 */
let requests: { add(value: number, attributes: Record<string, string>): void } | undefined;
function countRequest(key: string, result: CacheResult): void {
  requests ??= meter('@streampilot/bff').createCounter('streampilot.cache.requests', {
    description: 'BFF response cache lookups',
    unit: '{request}',
  });
  // bff:v1:<kind>:... -> <kind>
  requests.add(1, { 'cache.kind': key.split(':')[2] ?? 'unknown', 'cache.result': result });
}

/**
 * Read-through JSON cache on Redis. The cache is an optimisation, never a
 * dependency: if Redis is slow or down, requests fall through to the origin.
 */
export class ResponseCache {
  private readonly logger = new Logger(ResponseCache.name);

  constructor(private readonly redis: Redis) {}

  async getOrLoad<T>(
    key: string,
    ttlSec: number,
    load: () => Promise<T>,
    /** Only values that pass are stored, e.g. never cache an unpublished title. */
    cacheable: (value: T) => boolean = () => true,
  ): Promise<T> {
    if (ttlSec <= 0) return load();

    const cached = await this.read(key);
    if (cached !== undefined) return JSON.parse(cached) as T;
    const value = await load();
    if (cacheable(value)) {
      await this.write(key, JSON.stringify(value), ttlSec);
    }
    return value;
  }

  /** Drop keys after a change at the origin (used by publish events in Phase 4). */
  async invalidate(...keys: string[]): Promise<void> {
    try {
      if (keys.length > 0) await this.redis.del(...keys);
    } catch (error) {
      this.logger.warn({ err: error, keys }, 'Cache invalidation failed');
    }
  }

  private async read(key: string): Promise<string | undefined> {
    try {
      const value = (await this.redis.get(key)) ?? undefined;
      countRequest(key, value === undefined ? 'miss' : 'hit');
      return value;
    } catch (error) {
      countRequest(key, 'error');
      this.logger.warn({ err: error, key }, 'Cache read failed; using origin');
      return undefined;
    }
  }

  private async write(key: string, value: string, ttlSec: number): Promise<void> {
    try {
      await this.redis.set(key, value, 'EX', ttlSec);
    } catch (error) {
      this.logger.warn({ err: error, key }, 'Cache write failed');
    }
  }
}

export function createRedis(url: string): Redis {
  return new Redis(url, {
    // Fail a command fast instead of queueing it while Redis is unreachable.
    maxRetriesPerRequest: 1,
    commandTimeout: 250,
    enableOfflineQueue: false,
    lazyConnect: false,
  });
}

/** Cache keys in one place, versioned so a shape change never reads stale JSON. */
export const cacheKeys = {
  home: (device: string) => `bff:v1:home:${device}`,
  titleBySlug: (slug: string) => `bff:v1:title:slug:${slug}`,
  similar: (titleId: string, limit: number) => `bff:v1:title:similar:${titleId}:${limit}`,
};
