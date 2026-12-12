import { baseServiceEnvSchema } from '@streampilot/config';
import { z } from 'zod';

export const catalogEnvSchema = baseServiceEnvSchema.extend({
  /** postgresql://user:pass@host:5432/catalog?schema=catalog */
  DATABASE_URL: z.url(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  INTERNAL_TOKEN_SECRET: z.string().min(32),
});

export type CatalogEnv = z.infer<typeof catalogEnvSchema>;

/** Injection token for the validated env. */
export const CATALOG_ENV = Symbol('CATALOG_ENV');
