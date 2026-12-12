import { randomUUID } from 'node:crypto';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { EVENT_KEYS, type EventDataMap, type EventKey } from '../generated/events';
import { eventDataSchemas } from '../generated/registry';
import envelopeSchema from './envelope.schema.json';

/** The EventBridge bus every domain event goes to. */
export const EVENT_BUS_NAME = 'streampilot';

/** Producer names, used as the envelope `source` and the EventBridge source. */
export const EVENT_SOURCES = {
  ai: 'streampilot.ai',
  catalog: 'streampilot.catalog',
  onUpload: 'streampilot.on-upload',
  playback: 'streampilot.playback',
  workflow: 'streampilot.workflow',
} as const;

type TypeOf<K extends EventKey> = K extends `${infer T}.v${number}` ? T : never;
type VersionOf<K extends EventKey> = K extends `${string}.v${infer V extends number}` ? V : never;

export interface EventEnvelope<K extends EventKey = EventKey> {
  id: string;
  type: TypeOf<K>;
  version: VersionOf<K>;
  source: string;
  time: string;
  traceparent?: string;
  correlationId?: string;
  data: EventDataMap[K];
}

/** Any known event. Narrow it with `eventKeyOf(event) === 'TitleUploaded.v1'` or on `type`. */
export type StreamPilotEvent = { [K in EventKey]: EventEnvelope<K> }[EventKey];

export class EventValidationError extends Error {
  constructor(readonly errors: readonly string[]) {
    super(`Invalid event: ${errors.join('; ')}`);
    this.name = 'EventValidationError';
  }
}

export type ValidationResult =
  { valid: true; event: StreamPilotEvent } | { valid: false; errors: string[] };

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
// Our own annotations on payload schemas; Ajv's strict mode rejects unknown keywords otherwise.
ajv.addVocabulary(['x-event-type', 'x-event-version']);

const validateEnvelope = ajv.compile(envelopeSchema);
const dataValidators = new Map<EventKey, ValidateFunction>();

function dataValidator(key: EventKey): ValidateFunction {
  let validator = dataValidators.get(key);
  if (!validator) {
    validator = ajv.compile(eventDataSchemas[key]);
    dataValidators.set(key, validator);
  }
  return validator;
}

function formatErrors(validator: ValidateFunction, prefix: string): string[] {
  return (validator.errors ?? []).map(
    (error) => `${prefix}${error.instancePath || '/'} ${error.message ?? 'is invalid'}`,
  );
}

export function isEventKey(value: string): value is EventKey {
  return (EVENT_KEYS as readonly string[]).includes(value);
}

/** "TitleUploaded.v1". Also the EventBridge detail-type. */
export function eventKeyOf(event: { type: string; version: number }): string {
  return `${event.type}.v${event.version}`;
}

/** Check the envelope and the payload. Use it at every consumer boundary. */
export function validateEvent(input: unknown): ValidationResult {
  if (!validateEnvelope(input)) {
    return { valid: false, errors: formatErrors(validateEnvelope, 'envelope') };
  }
  const envelope = input as { type: string; version: number; data: unknown };
  const key = eventKeyOf(envelope);
  if (!isEventKey(key)) {
    return { valid: false, errors: [`unknown event ${key}`] };
  }
  const validateData = dataValidator(key);
  if (!validateData(envelope.data)) {
    return { valid: false, errors: formatErrors(validateData, 'data') };
  }
  return { valid: true, event: input as unknown as StreamPilotEvent };
}

/** Like validateEvent, but throws EventValidationError. */
export function parseEvent(input: unknown): StreamPilotEvent {
  const result = validateEvent(input);
  if (!result.valid) {
    throw new EventValidationError(result.errors);
  }
  return result.event;
}

export interface CreateEventOptions {
  source: string;
  traceparent?: string;
  correlationId?: string;
  /** For tests and replays; a fresh UUID and the current time by default. */
  id?: string;
  time?: Date;
}

/**
 * Build a validated envelope. Producers fail fast on a contract violation
 * instead of publishing an event every consumer will reject.
 */
export function createEvent<K extends EventKey>(
  key: K,
  data: EventDataMap[K],
  options: CreateEventOptions,
): EventEnvelope<K> {
  const separator = key.lastIndexOf('.v');
  const event = {
    id: options.id ?? randomUUID(),
    type: key.slice(0, separator),
    version: Number(key.slice(separator + 2)),
    source: options.source,
    time: (options.time ?? new Date()).toISOString(),
    ...(options.traceparent === undefined ? {} : { traceparent: options.traceparent }),
    ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    data,
  };
  return parseEvent(event) as EventEnvelope<K>;
}
