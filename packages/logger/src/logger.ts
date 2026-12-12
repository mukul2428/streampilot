import { isSpanContextValid, trace } from '@opentelemetry/api';
import { pino, stdTimeFunctions, type DestinationStream, type Logger } from 'pino';

export type { Logger };

export interface LoggerOptions {
  /** Service name, added to every line as `service`. */
  service: string;
  level?: string;
  /** Human-readable output for local development (needs the optional pino-pretty). */
  pretty?: boolean;
  /** Extra fields on every line, such as `version` or `region`. */
  base?: Record<string, unknown>;
  /** Where to write. Defaults to stdout; tests pass an in-memory stream. */
  destination?: DestinationStream;
}

/**
 * Fields that must never reach the logs. Paths follow pino's redact syntax;
 * `*` matches one level of nesting.
 */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-internal-token"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'authorization',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
];

/**
 * Adds the active OpenTelemetry trace and span ids to each line, so a log line
 * can be joined to its trace in Grafana Tempo or CloudWatch.
 */
function traceContextMixin(): Record<string, string> {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return {};
  }
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
    trace_flags: `0${spanContext.traceFlags.toString(16)}`,
  };
}

export function createLogger(options: LoggerOptions): Logger {
  const config = {
    level: options.level ?? 'info',
    base: { service: options.service, ...options.base },
    timestamp: stdTimeFunctions.isoTime,
    messageKey: 'message',
    // Emit `"level":"info"` rather than a number: easier to filter in CloudWatch Logs Insights.
    formatters: { level: (label: string) => ({ level: label }) },
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
    mixin: traceContextMixin,
  };

  if (options.destination) {
    return pino(config, options.destination);
  }
  if (options.pretty) {
    return pino({
      ...config,
      transport: { target: 'pino-pretty', options: { colorize: true, messageKey: 'message' } },
    });
  }
  return pino(config);
}
