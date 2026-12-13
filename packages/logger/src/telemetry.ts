import { metrics, type Meter } from '@opentelemetry/api';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { AwsInstrumentation } from '@opentelemetry/instrumentation-aws-sdk';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { GraphQLInstrumentation } from '@opentelemetry/instrumentation-graphql';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

/**
 * OpenTelemetry for a Node service: traces, metrics and logs, exported over OTLP to the
 * collector (locally the Grafana stack in docker-compose; in AWS an ADOT sidecar).
 *
 * Call it before anything else is loaded: the instrumentations patch `http`, `express`,
 * `pg`, `ioredis` and the AWS SDK when those modules are first required. Each service does
 * this in `src/instrument.ts`, imported on the first line of `main.ts`.
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set, so tests and CI export nothing. The
 * exporters read the standard OTEL_* variables (endpoint, headers, timeouts).
 */
export interface TelemetryOptions {
  serviceName: string;
  serviceVersion?: string;
  env?: NodeJS.ProcessEnv;
}

export interface Telemetry {
  enabled: boolean;
  shutdown(): Promise<void>;
}

/** Health probes run every few seconds; tracing them would bury the requests worth reading. */
const IGNORED_PATHS = /^\/(health|docs)/;

export function startTelemetry(options: TelemetryOptions): Telemetry {
  const env = options.env ?? process.env;
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_SDK_DISABLED === 'true') {
    return { enabled: false, shutdown: () => Promise.resolve() };
  }

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      [ATTR_SERVICE_VERSION]: options.serviceVersion ?? '0.0.0',
    }),
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: 15_000,
      }),
    ],
    logRecordProcessors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => IGNORED_PATHS.test(request.url ?? ''),
      }),
      // Node's built-in fetch, which the services use to call each other.
      new UndiciInstrumentation(),
      new ExpressInstrumentation(),
      new GraphQLInstrumentation({ mergeItems: true, ignoreTrivialResolveSpans: true }),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
      new AwsInstrumentation({ suppressInternalInstrumentation: true }),
      // Sends every pino line to the collector (then Loki). Trace ids are already on each line
      // through the logger's mixin, so the instrumentation does not add them a second time.
      new PinoInstrumentation({ disableLogCorrelation: true }),
    ],
  });
  sdk.start();

  let stopped: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    // Flush what is buffered, but never hold up the process exit for long.
    stopped ??= Promise.race([
      sdk.shutdown(),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
    ]).catch(() => undefined);
    return stopped;
  };
  // No signal handlers here: a SIGINT listener would stop Node from exiting on Ctrl+C. Spans
  // are exported every few seconds anyway; services may call shutdown() to flush the rest.
  return { enabled: true, shutdown };
}

/** The meter for a service's own metrics (cache hits, queue depth, LLM tokens). */
export function meter(name: string): Meter {
  return metrics.getMeter(name);
}
