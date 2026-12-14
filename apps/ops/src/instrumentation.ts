/**
 * Next.js calls register() once per server instance. OpenTelemetry's Node SDK does not run on
 * the edge runtime, so it is loaded only on the Node.js runtime.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startNodeTelemetry } = await import('./instrumentation.node');
    await startNodeTelemetry();
  }
}
