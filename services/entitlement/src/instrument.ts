// Imported on the first line of main.ts: OpenTelemetry must patch http, express, pg, ioredis
// and the AWS SDK before anything requires them. Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
import { startTelemetry } from '@streampilot/logger/telemetry';

export const telemetry = startTelemetry({ serviceName: 'entitlement' });
