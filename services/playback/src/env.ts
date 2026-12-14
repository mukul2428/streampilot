import { awsEnvSchema, baseServiceEnvSchema, commaSeparatedList } from '@streampilot/config';
import { z } from 'zod';

export const playbackEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  CATALOG_URL: z.url(),
  ENTITLEMENT_URL: z.url(),
  PLAYBACK_TABLE: z.string().min(1),
  MEDIA_BUCKET: z.string().min(1),
  MANIFEST_URL_TTL_SEC: z.coerce.number().int().min(60).max(43_200).default(3600),
  /**
   * `kafka` sends player events to KAFKA_TOPIC (local), `kinesis` to KINESIS_STREAM_NAME
   * (AWS); `log` only logs them (tests, no broker).
   */
  TELEMETRY_TRANSPORT: z.enum(['log', 'kafka', 'kinesis']).default('log'),
  KAFKA_BROKERS: commaSeparatedList.default(['localhost:9092']),
  KAFKA_TOPIC: z.string().min(1).default('playback.events'),
  KINESIS_STREAM_NAME: z.string().min(1).default('playback-events'),
});

export type PlaybackEnv = z.infer<typeof playbackEnvSchema>;

export const PLAYBACK_ENV = Symbol('PLAYBACK_ENV');
