import { context, propagation, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  KafkaTelemetryPublisher,
  type PlaybackTelemetryEvent,
  type TelemetryProducer,
} from './telemetry';

function fakeProducer(): TelemetryProducer & { sent: unknown[]; closed: boolean } {
  const fake = {
    sent: [] as unknown[],
    closed: false,
    send(request: unknown) {
      fake.sent.push(request);
      return Promise.resolve();
    },
    close() {
      fake.closed = true;
      return Promise.resolve();
    },
  };
  return fake;
}

const event = (titleId: string): PlaybackTelemetryEvent => ({
  eventId: '0b8a4f0e-2a7e-4d6b-9a52-0c3b8f8f2a10',
  type: 'START',
  sessionId: 's-1',
  userId: 'u-1',
  titleId,
  startupMs: 900,
  occurredAt: '2026-12-13T10:00:00.000Z',
});

describe('KafkaTelemetryPublisher', () => {
  it('sends each event as JSON keyed by title id, waiting for all replicas', async () => {
    const producer = fakeProducer();
    const publisher = new KafkaTelemetryPublisher(producer, 'playback.events');

    await publisher.publish([event('t-1'), event('t-2')]);

    expect(producer.sent).toEqual([
      {
        acks: -1,
        messages: [
          { topic: 'playback.events', key: 't-1', value: JSON.stringify(event('t-1')) },
          { topic: 'playback.events', key: 't-2', value: JSON.stringify(event('t-2')) },
        ],
      },
    ]);
  });

  it('skips empty batches and closes the producer on shutdown', async () => {
    const producer = fakeProducer();
    const publisher = new KafkaTelemetryPublisher(producer, 'playback.events');
    await publisher.publish([]);
    await publisher.onApplicationShutdown();
    expect(producer.sent).toEqual([]);
    expect(producer.closed).toBe(true);
  });

  it('stamps the traceparent of the current trace on every record', async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parent = trace.setSpanContext(context.active(), {
      traceId,
      spanId: '00f067aa0ba902b7',
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });
    const producer = fakeProducer();
    const publisher = new KafkaTelemetryPublisher(producer, 'playback.events');

    try {
      await context.with(parent, () => publisher.publish([event('t-1')]));
    } finally {
      propagation.disable();
      context.disable();
    }

    const [request] = producer.sent as { messages: { headers?: { traceparent: string } }[] }[];
    expect(request?.messages[0]?.headers?.traceparent).toMatch(
      new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`),
    );
  });
});
