import { baseServiceEnvSchema, commaSeparatedList } from '@streampilot/config';
import { z } from 'zod';

export const bffEnvSchema = baseServiceEnvSchema.extend({
  OIDC_ISSUER_URL: z.url(),
  OIDC_AUDIENCE: z.string().min(1),
  CORS_ORIGINS: commaSeparatedList.default([]),
  REDIS_URL: z.url(),
  CATALOG_URL: z.url(),
  ENTITLEMENT_URL: z.url(),
  PLAYBACK_URL: z.url(),
  AI_URL: z.url(),
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  GRAPHQL_MAX_DEPTH: z.coerce.number().int().min(2).max(20).default(8),
  GRAPHQL_MAX_COMPLEXITY: z.coerce.number().int().min(10).max(100_000).default(5000),
  CACHE_HOME_TTL_SEC: z.coerce.number().int().min(0).max(3600).default(60),
  CACHE_TITLE_TTL_SEC: z.coerce.number().int().min(0).max(86_400).default(300),
});

export type BffEnv = z.infer<typeof bffEnvSchema>;

export const BFF_ENV = Symbol('BFF_ENV');
