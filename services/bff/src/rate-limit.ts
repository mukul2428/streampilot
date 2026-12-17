import {
  HttpException,
  HttpStatus,
  Logger,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { requestFrom, type Principal } from '@streampilot/auth';
import { type ErrorBody } from '@streampilot/nest-kit';
import { meter } from '@streampilot/logger/telemetry';
import { type Response } from 'express';
import { type Redis } from 'ioredis';

/**
 * A token bucket per key, kept in Redis so every BFF task shares it. The bucket holds up to
 * `burst` tokens and refills at `perSec` tokens a second; each request takes one. The script
 * runs atomically in Redis and uses Redis's clock, so tasks with skewed clocks still agree.
 * Returns [1, 0] when the request may go ahead, or [0, ms until a token is back].
 */
const TAKE_TOKEN = `
local perSec = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(state[1]) or burst
local at = tonumber(state[2]) or now
tokens = math.min(burst, tokens + (now - at) / 1000 * perSec)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / perSec * 1000) + 1000)
if allowed == 1 then return {1, 0} end
return {0, math.ceil((1 - tokens) / perSec * 1000)}
`;

export interface RateLimit {
  /** Sustained requests a second. 0 turns the limit off. */
  perSec: number;
  /** Requests allowed at once after a quiet spell. */
  burst: number;
}

export const rateLimitKey = (userId: string) => `bff:v1:ratelimit:user:${userId}`;

/** The error a client sees: HTTP 429 (REST) or `extensions.code` RATE_LIMITED (GraphQL). */
export class RateLimitedError extends HttpException {
  constructor(readonly retryAfterSec: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'RATE_LIMITED',
        message: `Too many requests. Try again in ${retryAfterSec} s.`,
        details: { retryAfterSec },
      } satisfies ErrorBody,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

let rejections: { add(value: number): void } | undefined;
function countRejection(): void {
  rejections ??= meter('@streampilot/bff').createCounter('streampilot.rate_limit.rejections', {
    description: 'Requests refused because the user went over their rate limit',
    unit: '{request}',
  });
  rejections.add(1);
}

/** Marks a request that has already taken its token (GraphQL runs guards per root field). */
const COUNTED = Symbol('rateLimitCounted');

interface LimitedRequest {
  principal?: Principal;
  res?: Response;
  [COUNTED]?: true;
}

/**
 * Limits each signed-in user to `limit`. Runs after the access-token guard, so it knows the
 * user; public routes (health checks) have no user and are not limited.
 *
 * Only per user here: browsers never call the BFF directly. The web and ops servers do
 * (ADR 0006), so every request reaches the BFF from a handful of server IPs. The per-IP limit
 * is at the public edge instead, an AWS WAF rule (ADR 0012).
 *
 * Like the response cache, the limiter is a safeguard, not a dependency: if Redis is down or
 * slow, requests go through.
 */
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private lastFailureLog = 0;

  constructor(
    private readonly redis: Redis,
    private readonly limit: RateLimit,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.limit.perSec <= 0) return true;
    const request = requestFrom(context) as LimitedRequest;
    if (request.principal === undefined || request[COUNTED] === true) return true;
    // One token per HTTP request, however many root fields a GraphQL operation has.
    request[COUNTED] = true;

    const retryAfterMs = await this.takeToken(rateLimitKey(request.principal.userId));
    if (retryAfterMs === 0) return true;

    const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    request.res?.setHeader('Retry-After', String(retryAfterSec));
    countRejection();
    throw new RateLimitedError(retryAfterSec);
  }

  /** 0 when allowed, otherwise the wait in ms. Lets the request through if Redis fails. */
  private async takeToken(key: string): Promise<number> {
    try {
      const [allowed, retryAfterMs] = (await this.redis.eval(
        TAKE_TOKEN,
        1,
        key,
        String(this.limit.perSec),
        String(this.limit.burst),
      )) as [number, number];
      return allowed === 1 ? 0 : retryAfterMs;
    } catch (error) {
      // At most one warning a minute: during an outage every request would log otherwise.
      if (Date.now() - this.lastFailureLog > 60_000) {
        this.lastFailureLog = Date.now();
        this.logger.warn({ err: error }, 'Rate limit check failed; letting requests through');
      }
      return 0;
    }
  }
}
