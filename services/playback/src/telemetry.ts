import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Producer, ProduceAcks, stringSerializers } from '@platformatic/kafka';
import { currentTraceparent, inProducerSpan } from '@streampilot/messaging/tracing';

export const PLAYBACK_EVENT_TYPES = [
  'START',
  'HEARTBEAT',
  'BUFFERING',
  'ERROR',
  'COMPLETE',
  'BITRATE_CHANGE',
] as const;
export type PlaybackEventType = (typeof PLAYBACK_EVENT_TYPES)[number];

/** One player event, as it goes onto the telemetry stream. */
export interface PlaybackTelemetryEvent {
  eventId: string;
  type: PlaybackEventType;
  sessionId: string;
  userId: string;
  titleId: string;
  deviceId?: string;
  positionSec?: number;
  bitrateKbps?: number;
  /** Time to first frame, for START. */
  startupMs?: number;
  bufferingMs?: number;
  errorCode?: string;
  occurredAt: string;
}

/**
 * Where telemetry goes: Kafka (`TELEMETRY_TRANSPORT=kafka`), where the catalog's
 * consumer aggregates it into PlaybackDailyStats, or just the log. On AWS this becomes
 * Kinesis (Phase 6). The player and the API never change: only the binding does.
 */
export interface TelemetryPublisher {
  publish(events: PlaybackTelemetryEvent[]): Promise<void>;
}

export const TELEMETRY_PUBLISHER = Symbol('TELEMETRY_PUBLISHER');

export class LogTelemetryPublisher implements TelemetryPublisher {
  private readonly logger = new Logger('Telemetry');

  publish(events: PlaybackTelemetryEvent[]): Promise<void> {
    for (const event of events) {
      this.logger.log({ telemetry: event }, `playback ${event.type}`);
    }
    return Promise.resolve();
  }
}

/** The part of a Kafka producer this publisher needs, so tests can pass a fake. */
export interface TelemetryProducer {
  send(request: {
    messages: {
      topic: string;
      key: string;
      value: string;
      headers?: Record<string, string>;
    }[];
    acks?: number;
  }): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Sends player events to Kafka, keyed by title id: all events of a title land on the
 * same partition, so the consumer sees them in order. `acks: -1` waits for the broker
 * to persist the batch. Callers already treat failures as non-fatal for playback.
 * Each record carries the W3C `traceparent` header, so the catalog's consumer span
 * joins the trace of the request that sent the events.
 */
export class KafkaTelemetryPublisher implements TelemetryPublisher, OnApplicationShutdown {
  constructor(
    private readonly producer: TelemetryProducer,
    private readonly topic: string,
  ) {}

  static connect(brokers: string[], topic: string): KafkaTelemetryPublisher {
    const producer = new Producer({
      clientId: 'playback-telemetry',
      bootstrapBrokers: brokers,
      serializers: stringSerializers,
    });
    return new KafkaTelemetryPublisher(producer, topic);
  }

  async publish(events: PlaybackTelemetryEvent[]): Promise<void> {
    if (events.length === 0) return;
    const attributes = {
      'messaging.system': 'kafka',
      'messaging.operation.type': 'send',
      'messaging.destination.name': this.topic,
      'messaging.batch.message_count': events.length,
    };
    await inProducerSpan(`send ${this.topic}`, attributes, async () => {
      const traceparent = currentTraceparent();
      await this.producer.send({
        messages: events.map((event) => ({
          topic: this.topic,
          key: event.titleId,
          value: JSON.stringify(event),
          ...(traceparent === undefined ? {} : { headers: { traceparent } }),
        })),
        acks: ProduceAcks.ALL,
      });
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.producer.close();
  }
}
