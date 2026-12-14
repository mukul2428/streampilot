import { awsEnvSchema, baseServiceEnvSchema, commaSeparatedList } from '@streampilot/config';
import { z } from 'zod';

export const catalogEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  /** postgresql://user:pass@host:5432/catalog?schema=catalog */
  DATABASE_URL: z.url(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  /** TitlePublished.v1 (and PlaybackError.v1 alerts) go to this EventBridge bus. */
  EVENT_BUS_NAME: z.string().min(1).default('streampilot'),

  /** Playback telemetry consumer. Leave KAFKA_BROKERS empty to run without it. */
  KAFKA_BROKERS: commaSeparatedList.optional(),
  KAFKA_TELEMETRY_TOPIC: z.string().min(1).default('playback.events'),
  KAFKA_CONSUMER_GROUP: z.string().min(1).default('catalog-telemetry'),
  /** The same telemetry from Kinesis (AWS). Leave empty to run without it. */
  KINESIS_STREAM_NAME: z.string().min(1).optional(),
  /** Alert (PlaybackError.v1) when a title's errors / starts today reach this rate... */
  PLAYBACK_ALERT_ERROR_RATE: z.coerce.number().gt(0).max(1).default(0.05),
  /** ...once it has at least this many starts today, so 1 error in 2 starts is not an alert. */
  PLAYBACK_ALERT_MIN_STARTS: z.coerce.number().int().min(1).default(50),
});

export type CatalogEnv = z.infer<typeof catalogEnvSchema>;

/** Injection token for the validated env. */
export const CATALOG_ENV = Symbol('CATALOG_ENV');
