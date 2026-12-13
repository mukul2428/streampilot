import { type EventBridgeClient, type PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { context, propagation, SpanKind, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { createEvent, EVENT_SOURCES, type StreamPilotEvent } from '@streampilot/contracts';
import { SqsEventConsumer } from './consumer';
import { EventBridgePublisher } from './publisher';
import { currentTraceparent } from './tracing';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
});
afterAll(() => {
  trace.disable();
  context.disable();
  propagation.disable();
});
beforeEach(() => {
  exporter.reset();
});

const published = (): StreamPilotEvent =>
  createEvent(
    'TitlePublished.v1',
    {
      titleId: '11111111-1111-4111-8111-111111111111',
      slug: 'orbit-heist',
      publishedAt: '2026-12-13T00:00:00.000Z',
      publishedBy: 'u-editor',
    },
    { source: EVENT_SOURCES.catalog },
  );

function capturingEventBridge(): { client: EventBridgeClient; details: StreamPilotEvent[] } {
  const details: StreamPilotEvent[] = [];
  const client = {
    send: (command: PutEventsCommand) => {
      for (const entry of command.input.Entries ?? []) {
        details.push(JSON.parse(entry.Detail ?? '{}') as StreamPilotEvent);
      }
      return Promise.resolve({ FailedEntryCount: 0, Entries: [] });
    },
  } as unknown as EventBridgeClient;
  return { client, details };
}

function queueWith(body: string): SQSClient {
  return {
    send: (command: unknown) =>
      Promise.resolve(
        command instanceof ReceiveMessageCommand
          ? { Messages: [{ MessageId: 'm-1', ReceiptHandle: 'r-1', Body: body }] }
          : {},
      ),
  } as unknown as SQSClient;
}

describe('trace context across the queue', () => {
  it('stamps the producer span on the envelope, and the consumer continues that trace', async () => {
    const { client, details } = capturingEventBridge();
    const tracer = trace.getTracer('test');

    const traceId = await tracer.startActiveSpan('POST /graphql', async (span) => {
      await new EventBridgePublisher(client, 'streampilot').publish(published());
      span.end();
      return span.spanContext().traceId;
    });

    const sent = details[0];
    expect(sent?.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));

    let handledIn: string | undefined;
    const consumer = new SqsEventConsumer({
      client: queueWith(JSON.stringify({ detail: sent })),
      queueUrl: 'http://localhost:4566/000000000000/bff-events',
      handler: () => {
        handledIn = trace.getActiveSpan()?.spanContext().traceId;
        return Promise.resolve();
      },
    });
    await consumer.pollOnce(0);

    expect(handledIn).toBe(traceId);
    const spans = exporter.getFinishedSpans();
    const producer = spans.find((s) => s.kind === SpanKind.PRODUCER);
    const consumerSpan = spans.find((s) => s.kind === SpanKind.CONSUMER);
    expect(producer?.name).toBe('publish TitlePublished.v1');
    expect(consumerSpan?.name).toBe('process TitlePublished.v1');
    expect(consumerSpan?.parentSpanContext?.spanId).toBe(producer?.spanContext().spanId);
    expect(consumerSpan?.attributes['messaging.destination.name']).toBe('bff-events');
  });

  it('records a failing handler on the consumer span', async () => {
    const consumer = new SqsEventConsumer({
      client: queueWith(JSON.stringify(published())),
      queueUrl: 'q',
      handler: () => Promise.reject(new Error('catalog down')),
    });
    expect(await consumer.pollOnce(0)).toBe(0);
    const span = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.CONSUMER);
    expect(span?.status.code).toBe(2);
    expect(span?.events[0]?.name).toBe('exception');
  });

  it('has no traceparent outside a span', () => {
    expect(currentTraceparent()).toBeUndefined();
  });
});
