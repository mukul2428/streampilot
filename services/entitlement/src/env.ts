import { awsEnvSchema, baseServiceEnvSchema } from '@streampilot/config';
import { z } from 'zod';
import { PLANS } from './rules';

export const entitlementEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  ENTITLEMENT_TABLE: z.string().min(1),
  DEFAULT_PLAN: z.enum(PLANS).default('FREE'),
  SESSION_TTL_SEC: z.coerce.number().int().min(30).max(3600).default(90),
  HEARTBEAT_INTERVAL_SEC: z.coerce.number().int().min(5).max(600).default(30),
});

export type EntitlementEnv = z.infer<typeof entitlementEnvSchema>;

export const ENTITLEMENT_ENV = Symbol('ENTITLEMENT_ENV');
