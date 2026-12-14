/**
 * Traces server rendering and server actions, and the server-side fetch calls they make (the
 * undici instrumentation adds the W3C traceparent header, so the BFF continues the trace).
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
 *
 * The SDK is imported by Node at runtime instead of being bundled: its instrumentations patch
 * modules as Node loads them, which does not work for code inside the server bundle.
 */
export async function startNodeTelemetry(): Promise<void> {
  const { startTelemetry } = await import(
    /* webpackIgnore: true */ '@streampilot/logger/telemetry'
  );
  startTelemetry({ serviceName: 'web' });
}
