import { startTelemetry } from './telemetry';

describe('startTelemetry', () => {
  it('stays off without an OTLP endpoint, so tests and CI export nothing', async () => {
    const telemetry = startTelemetry({ serviceName: 'test', env: {} });
    expect(telemetry.enabled).toBe(false);
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
  });

  it('can be switched off explicitly', () => {
    const telemetry = startTelemetry({
      serviceName: 'test',
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1', OTEL_SDK_DISABLED: 'true' },
    });
    expect(telemetry.enabled).toBe(false);
  });

  it('starts with an endpoint and shuts down without waiting on an unreachable collector', async () => {
    const telemetry = startTelemetry({
      serviceName: 'test',
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' },
    });
    expect(telemetry.enabled).toBe(true);
    const started = Date.now();
    await telemetry.shutdown();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
