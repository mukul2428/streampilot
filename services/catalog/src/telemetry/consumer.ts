import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Consumer, Producer, stringDeserializers, stringSerializers } from '@platformatic/kafka';
import { inConsumerSpan } from '@streampilot/messaging';
import { CATALOG_ENV, type CatalogEnv } from '../env';
import { TelemetryAggregator, telemetryEventSchema } from './aggregator';

export type RecordOutcome = 'counted' | 'duplicate' | 'invalid' | 'failed';

/** Tries per record before it is parked on the dead-letter topic. */
const MAX_ATTEMPTS = 5;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads `playback.events` from Kafka and hands each record to the aggregator.
 *
 * - Offsets are committed by hand, after a record is counted, so a crash re-reads it
 *   (at least once); the aggregator's dedupe table makes that harmless.
 * - A record that is not valid telemetry, or keeps failing, goes to
 *   `playback.events.dlq` so one bad record cannot stop the partition.
 * - Started only when KAFKA_BROKERS is set; the catalog's HTTP API never depends on it.
 * - Each record is handled in a CONSUMER span that continues the trace named by its
 *   `traceparent` header (stamped by the playback service).
 */
@Injectable()
export class TelemetryConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TelemetryConsumer.name);
  private consumer: Consumer<string, string, string, string> | undefined;
  private dlq: Producer<string, string, string, string> | undefined;
  private loop: Promise<void> | undefined;
  private pruneTimer: NodeJS.Timeout | undefined;
  private stopping = false;

  constructor(
    private readonly aggregator: TelemetryAggregator,
    @Inject(CATALOG_ENV) private readonly env: CatalogEnv,
  ) {}

  onApplicationBootstrap(): void {
    const brokers = this.env.KAFKA_BROKERS;
    if (brokers === undefined || brokers.length === 0) {
      this.logger.log('KAFKA_BROKERS is not set: playback telemetry consumer is off');
      return;
    }
    this.consumer = new Consumer({
      clientId: 'catalog-telemetry',
      groupId: this.env.KAFKA_CONSUMER_GROUP,
      bootstrapBrokers: brokers,
      deserializers: stringDeserializers,
      autocommit: false,
    });
    this.dlq = new Producer({
      clientId: 'catalog-telemetry-dlq',
      bootstrapBrokers: brokers,
      serializers: stringSerializers,
    });
    this.loop = this.run();
    this.pruneTimer = setInterval(() => {
      this.aggregator.pruneProcessed().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'Pruning processed telemetry ids failed');
      });
    }, PRUNE_EVERY_MS);
    this.pruneTimer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    await this.consumer?.close(true);
    await this.loop;
    await this.dlq?.close();
  }

  /** Handle one record's value. Exposed for tests; never throws. */
  async processRecord(value: string | undefined): Promise<RecordOutcome> {
    let event;
    try {
      event = telemetryEventSchema.parse(JSON.parse(value ?? ''));
    } catch {
      return 'invalid';
    }
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        return (await this.aggregator.apply(event)) ? 'counted' : 'duplicate';
      } catch (error) {
        this.logger.warn(
          { err: error, eventId: event.eventId, attempt },
          'Counting telemetry failed',
        );
        if (this.stopping) break;
        await sleep(Math.min(200 * 2 ** attempt, 5_000));
      }
    }
    return 'failed';
  }

  private async run(): Promise<void> {
    const consumer = this.consumer;
    if (!consumer) return;
    while (!this.stopping) {
      try {
        const stream = await consumer.consume({
          topics: [this.env.KAFKA_TELEMETRY_TOPIC],
          // Resume from the group's committed offset; a new group starts at the beginning.
          mode: 'committed',
          fallbackMode: 'earliest',
        });
        this.logger.log({ topic: this.env.KAFKA_TELEMETRY_TOPIC }, 'Consuming playback telemetry');
        for await (const message of stream) {
          const attributes = {
            'messaging.system': 'kafka',
            'messaging.operation.type': 'process',
            'messaging.destination.name': message.topic,
            'messaging.destination.partition.id': String(message.partition),
            'messaging.kafka.offset': Number(message.offset),
          };
          const outcome = await inConsumerSpan(
            `process ${message.topic}`,
            message.headers.get('traceparent'),
            attributes,
            () => this.processRecord(message.value),
          );
          if (outcome === 'failed' && this.isStopping()) return; // not committed: re-read on restart
          if (outcome === 'invalid' || outcome === 'failed') {
            await this.deadLetter(message.value, outcome);
          }
          await message.commit();
        }
      } catch (error) {
        if (this.isStopping()) return;
        this.logger.warn({ err: error }, 'Kafka consumer stopped; reconnecting in 5 s');
        await sleep(5_000);
      }
    }
  }

  /** A method, not the field: shutdown flips it while the loop awaits. */
  private isStopping(): boolean {
    return this.stopping;
  }

  private async deadLetter(value: string | undefined, reason: RecordOutcome): Promise<void> {
    this.logger.error({ reason }, 'Parking a telemetry record on the dead-letter topic');
    await this.dlq?.send({
      messages: [
        {
          topic: `${this.env.KAFKA_TELEMETRY_TOPIC}.dlq`,
          value: value ?? '',
          headers: { reason },
        },
      ],
    });
  }
}
