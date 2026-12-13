import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';

/**
 * Trace context across the asynchronous hops (EventBridge -> SQS, Kafka).
 *
 * A producer stamps the W3C `traceparent` of its current span on the message (the event
 * envelope's `traceparent` field, or a Kafka header). The consumer continues that trace, so
 * one trace in Grafana Tempo runs from the editor's click through the queue to the worker.
 * Without an OpenTelemetry SDK installed (tests, CI) every function here is a no-op.
 */
const tracer = trace.getTracer('@streampilot/messaging');

/** The current span's `traceparent`, or undefined when nothing is being traced. */
export function currentTraceparent(active: Context = context.active()): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(active, carrier);
  return carrier.traceparent;
}

/** The context a message's `traceparent` describes (the active one if it has none). */
export function contextFrom(traceparent: string | undefined): Context {
  if (traceparent === undefined) return context.active();
  return propagation.extract(context.active(), { traceparent });
}

/** Run `work` in a span, record a failure on it, and always end it. */
async function inSpan<T>(span: Span, parent: Context, work: () => Promise<T>): Promise<T> {
  try {
    return await context.with(trace.setSpan(parent, span), work);
  } catch (error) {
    span.recordException(error as Error);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

/** A PRODUCER span around a send; `work` reads the span's traceparent to stamp on messages. */
export function inProducerSpan<T>(
  name: string,
  attributes: Record<string, string | number>,
  work: () => Promise<T>,
): Promise<T> {
  const parent = context.active();
  const span = tracer.startSpan(name, { kind: SpanKind.PRODUCER, attributes }, parent);
  return inSpan(span, parent, work);
}

/** A CONSUMER span that continues the producer's trace for the handling of one message. */
export function inConsumerSpan<T>(
  name: string,
  traceparent: string | undefined,
  attributes: Record<string, string | number>,
  work: () => Promise<T>,
): Promise<T> {
  const parent = contextFrom(traceparent);
  const span = tracer.startSpan(name, { kind: SpanKind.CONSUMER, attributes }, parent);
  return inSpan(span, parent, work);
}
