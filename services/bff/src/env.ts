import { awsEnvSchema, baseServiceEnvSchema, commaSeparatedList } from '@streampilot/config';
import { z } from 'zod';

export const bffEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  OIDC_ISSUER_URL: z.url(),
  OIDC_AUDIENCE: z.string().min(1),
  /** Only when the issuer's public URL is unreachable from here (Kubernetes): its internal one. */
  OIDC_DISCOVERY_URL: z.url().optional(),
  CORS_ORIGINS: commaSeparatedList.default([]),
  REDIS_URL: z.url(),
  CATALOG_URL: z.url(),
  ENTITLEMENT_URL: z.url(),
  PLAYBACK_URL: z.url(),
  AI_URL: z.url(),
  WORKFLOW_URL: z.url(),
  /** TitlePublished.v1 arrives here; the BFF drops cached pages that show the title. */
  BFF_EVENTS_QUEUE_URL: z.url().optional(),
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  GRAPHQL_MAX_DEPTH: z.coerce.number().int().min(2).max(20).default(8),
  GRAPHQL_MAX_COMPLEXITY: z.coerce.number().int().min(10).max(100_000).default(5000),
  CACHE_HOME_TTL_SEC: z.coerce.number().int().min(0).max(3600).default(60),
  CACHE_TITLE_TTL_SEC: z.coerce.number().int().min(0).max(86_400).default(300),
  /** Per-user token bucket (see rate-limit.ts). 0 requests a second turns it off. */
  RATE_LIMIT_USER_PER_SEC: z.coerce.number().min(0).max(10_000).default(20),
  RATE_LIMIT_USER_BURST: z.coerce.number().int().min(1).max(100_000).default(60),
});

export type BffEnv = z.infer<typeof bffEnvSchema>;

export const BFF_ENV = Symbol('BFF_ENV');
