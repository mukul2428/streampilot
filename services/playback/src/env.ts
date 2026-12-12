import { awsEnvSchema, baseServiceEnvSchema } from '@streampilot/config';
import { z } from 'zod';

export const playbackEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  CATALOG_URL: z.url(),
  ENTITLEMENT_URL: z.url(),
  PLAYBACK_TABLE: z.string().min(1),
  MEDIA_BUCKET: z.string().min(1),
  MANIFEST_URL_TTL_SEC: z.coerce.number().int().min(60).max(43_200).default(3600),
  // Kafka (local) and Kinesis (AWS) publishers join in Phase 4 with the telemetry consumer.
  TELEMETRY_TRANSPORT: z.enum(['log']).default('log'),
});

export type PlaybackEnv = z.infer<typeof playbackEnvSchema>;

export const PLAYBACK_ENV = Symbol('PLAYBACK_ENV');
