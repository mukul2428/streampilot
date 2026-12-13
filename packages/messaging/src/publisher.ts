import { type EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { eventKeyOf, type StreamPilotEvent } from '@streampilot/contracts';
import { currentTraceparent, inProducerSpan } from './tracing';

/** Where services send domain events. Build events with `createEvent`, which validates them. */
export interface EventPublisher {
  publish(...events: StreamPilotEvent[]): Promise<void>;
}

/** EventBridge accepts at most 10 entries per PutEvents call. */
const MAX_ENTRIES_PER_CALL = 10;

export class EventPublishError extends Error {
  constructor(
    message: string,
    readonly failed: { id: string; code?: string; message?: string }[],
  ) {
    super(message);
    this.name = 'EventPublishError';
  }
}

/**
 * Publishes to an EventBridge bus. Rules on the bus route each event by its
 * detail-type ("TitlePublished.v1") to SQS queues and SNS topics, so producers do
 * not know their consumers. The whole envelope (id, type, version, source, time,
 * data) travels as the event detail. Each batch is sent in a PRODUCER span whose
 * `traceparent` goes on the envelope, so consumers continue the same trace.
 */
export class EventBridgePublisher implements EventPublisher {
  constructor(
    private readonly client: EventBridgeClient,
    private readonly busName: string,
  ) {}

  async publish(...events: StreamPilotEvent[]): Promise<void> {
    for (let start = 0; start < events.length; start += MAX_ENTRIES_PER_CALL) {
      await this.publishBatch(events.slice(start, start + MAX_ENTRIES_PER_CALL));
    }
  }

  private publishBatch(events: StreamPilotEvent[]): Promise<void> {
    const name = `publish ${events.map(eventKeyOf).join(', ')}`;
    return inProducerSpan(
      name,
      {
        'messaging.system': 'aws_eventbridge',
        'messaging.operation.type': 'send',
        'messaging.destination.name': this.busName,
        'messaging.batch.message_count': events.length,
      },
      async () => {
        const traceparent = currentTraceparent();
        // An event that already carries a trace (one built for a retry) keeps it.
        const batch = events.map((event) =>
          event.traceparent === undefined && traceparent !== undefined
            ? { ...event, traceparent }
            : event,
        );
        await this.send(batch);
      },
    );
  }

  private async send(batch: StreamPilotEvent[]): Promise<void> {
    const result = await this.client.send(
      new PutEventsCommand({
        Entries: batch.map((event) => ({
          EventBusName: this.busName,
          Source: event.source,
          DetailType: eventKeyOf(event),
          Detail: JSON.stringify(event),
          Time: new Date(event.time),
        })),
      }),
    );
    // PutEvents can succeed as a call while rejecting single entries.
    if ((result.FailedEntryCount ?? 0) > 0) {
      const failed = (result.Entries ?? []).flatMap((entry, index) =>
        entry.ErrorCode === undefined
          ? []
          : [
              {
                id: batch[index]?.id ?? 'unknown',
                code: entry.ErrorCode,
                ...(entry.ErrorMessage === undefined ? {} : { message: entry.ErrorMessage }),
              },
            ],
      );
      throw new EventPublishError(`EventBridge rejected ${failed.length} event(s)`, failed);
    }
  }
}

/** Keeps published events in memory. For tests, and for running a service without AWS. */
export class InMemoryEventPublisher implements EventPublisher {
  readonly events: StreamPilotEvent[] = [];

  publish(...events: StreamPilotEvent[]): Promise<void> {
    this.events.push(...events);
    return Promise.resolve();
  }

  /** Published events of one type, e.g. `ofType('TitlePublished')`. */
  ofType<T extends StreamPilotEvent['type']>(type: T): Extract<StreamPilotEvent, { type: T }>[] {
    return this.events.filter(
      (event): event is Extract<StreamPilotEvent, { type: T }> => event.type === type,
    );
  }
}
