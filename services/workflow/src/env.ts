import { awsEnvSchema, baseServiceEnvSchema } from '@streampilot/config';
import { z } from 'zod';

/** ISO-8601 duration as BPMN timers take it, e.g. PT48H or PT2M. */
const isoDuration = z
  .string()
  .regex(
    /^P(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/,
    'must be an ISO-8601 duration like PT48H',
  );

export const workflowEnvSchema = baseServiceEnvSchema.extend(awsEnvSchema.shape).extend({
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  CATALOG_URL: z.url(),

  /** Camunda 8 REST API (the SDK appends /v2). Basic auth in the lightweight local setup. */
  CAMUNDA_REST_ADDRESS: z.url(),
  CAMUNDA_USERNAME: z.string().min(1),
  CAMUNDA_PASSWORD: z.string().min(1),
  /** Job workers poll Camunda. Off in tests that only exercise the HTTP API. */
  WORKERS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  EVENT_BUS_NAME: z.string().min(1).default('streampilot'),
  /** TitleUploaded / TitleEnriched / TitleModerated arrive here. Unset: no consumer. */
  WORKFLOW_EVENTS_QUEUE_URL: z.url().optional(),
  NOTIFICATIONS_TOPIC_ARN: z.string().min(1),

  UPLOADS_BUCKET: z.string().min(1).default('streampilot-uploads'),
  UPLOAD_URL_TTL_SEC: z.coerce.number().int().min(60).max(3600).default(900),
  /** One pre-signed PUT can carry up to 5 GiB. */
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(5 * 1024 ** 3)
    .default(5 * 1024 ** 3),
  /** Transcoding is out of scope (docs/adr/0009): new titles play this sample stream. */
  DEFAULT_MEDIA_KEY: z.string().min(1).default('sample:tears-of-steel'),

  /** How long an editor has before admins are told the review is overdue. */
  REVIEW_TIMEOUT: isoDuration.default('PT48H'),
  /** How long to wait for the AI service before asking again (3 attempts, then an incident). */
  AI_RESPONSE_TIMEOUT: isoDuration.default('PT10M'),
});

export type WorkflowEnv = z.infer<typeof workflowEnvSchema>;

export const WORKFLOW_ENV = Symbol('WORKFLOW_ENV');
