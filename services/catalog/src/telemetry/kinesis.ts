import {
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  ListShardsCommand,
} from '@aws-sdk/client-kinesis';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { inConsumerSpan } from '@streampilot/messaging';
import { CATALOG_ENV, type CatalogEnv } from '../env';
import { TelemetryRecordProcessor } from './processor';

export interface KinesisRecord {
  sequenceNumber: string;
  data: string;
}

/** The three Kinesis calls the consumer makes, so tests can pass a fake stream. */
export interface KinesisReader {
  listShards(stream: string): Promise<string[]>;
  /** From the oldest record kept, or just after `afterSequence` when resuming. */
  shardIterator(stream: string, shardId: string, afterSequence?: string): Promise<string>;
  /** `next` is undefined once a closed shard (after a reshard) has been read to its end. */
  getRecords(iterator: string): Promise<{ records: KinesisRecord[]; next?: string }>;
  close(): void;
}

export const KINESIS_READER = Symbol('KINESIS_READER');

/** KinesisReader over the AWS SDK. */
export function sdkKinesisReader(client: KinesisClient): KinesisReader {
  return {
    async listShards(stream) {
      const ids: string[] = [];
      let nextToken: string | undefined;
      do {
        // ListShards takes either the stream name or a NextToken, never both.
        const page = await client.send(
          new ListShardsCommand(nextToken ? { NextToken: nextToken } : { StreamName: stream }),
        );
        for (const shard of page.Shards ?? []) if (shard.ShardId) ids.push(shard.ShardId);
        nextToken = page.NextToken;
      } while (nextToken);
      return ids;
    },
    async shardIterator(stream, shardId, afterSequence) {
      const result = await client.send(
        new GetShardIteratorCommand({
          StreamName: stream,
          ShardId: shardId,
          ...(afterSequence
            ? { ShardIteratorType: 'AFTER_SEQUENCE_NUMBER', StartingSequenceNumber: afterSequence }
            : { ShardIteratorType: 'TRIM_HORIZON' }),
        }),
      );
      if (!result.ShardIterator) throw new Error(`No iterator for shard ${shardId}`);
      return result.ShardIterator;
    },
    async getRecords(iterator) {
      const result = await client.send(
        new GetRecordsCommand({ ShardIterator: iterator, Limit: 500 }),
      );
      return {
        records: (result.Records ?? []).map((record) => ({
          sequenceNumber: record.SequenceNumber ?? '',
          data: Buffer.from(record.Data ?? new Uint8Array()).toString('utf8'),
        })),
        ...(result.NextShardIterator ? { next: result.NextShardIterator } : {}),
      };
    },
    close() {
      client.destroy();
    },
  };
}

export function createKinesisReader(env: CatalogEnv): KinesisReader {
  return sdkKinesisReader(
    new KinesisClient({
      region: env.AWS_REGION,
      ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
    }),
  );
}

/** The trace the playback service stamped into the record (Kinesis has no headers). */
export function traceparentOf(data: string): string | undefined {
  try {
    const value: unknown = JSON.parse(data);
    if (typeof value === 'object' && value !== null && 'traceparent' in value) {
      return typeof value.traceparent === 'string' ? value.traceparent : undefined;
    }
  } catch {
    // Not JSON: the processor reports it as invalid.
  }
  return undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads the playback telemetry stream from Kinesis on AWS: the counterpart of the Kafka
 * consumer, started only when KINESIS_STREAM_NAME is set.
 *
 * - One loop per shard. Each starts at the oldest record the stream keeps (TRIM_HORIZON,
 *   24 h) instead of a stored checkpoint: records read again after a restart are already
 *   in the aggregator's dedupe table (kept 8 days), so they are not counted twice. That
 *   also makes a second catalog task safe: both read, one counts.
 * - Kinesis allows 5 reads a second per shard, so the loop waits between reads (longer
 *   when the shard is idle).
 * - There is no dead-letter stream: a record that is invalid or keeps failing is logged
 *   with its sequence number and skipped, so one bad record cannot stop the shard.
 */
@Injectable()
export class KinesisTelemetryConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(KinesisTelemetryConsumer.name);
  private loop: Promise<void> | undefined;
  private stopping = false;
  /** Pauses between reads, in ms. Tests set them to 0. */
  readonly pause = { busy: 250, idle: 1_000, error: 5_000 };

  constructor(
    private readonly processor: TelemetryRecordProcessor,
    @Inject(CATALOG_ENV) private readonly env: CatalogEnv,
    @Inject(KINESIS_READER) private readonly reader: KinesisReader,
  ) {}

  onApplicationBootstrap(): void {
    const stream = this.env.KINESIS_STREAM_NAME;
    if (stream === undefined) {
      this.logger.log('KINESIS_STREAM_NAME is not set: Kinesis telemetry consumer is off');
      return;
    }
    this.loop = this.run(stream);
    this.processor.startPruning();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await this.loop;
    this.reader.close();
  }

  /** Read every shard until shutdown; shards closed by a reshard are read once to their end. */
  async run(stream: string): Promise<void> {
    const finished = new Set<string>();
    while (!this.isStopping()) {
      try {
        const shards = (await this.reader.listShards(stream)).filter((id) => !finished.has(id));
        if (shards.length === 0) {
          await sleep(this.pause.idle);
          continue;
        }
        this.logger.log({ stream, shards }, 'Consuming playback telemetry from Kinesis');
        const closed = await Promise.all(shards.map((id) => this.readShard(stream, id)));
        shards.forEach((id, index) => {
          if (closed[index]) finished.add(id);
        });
      } catch (error) {
        if (this.isStopping()) return;
        this.logger.warn({ err: error }, 'Listing Kinesis shards failed; retrying');
        await sleep(this.pause.error);
      }
    }
  }

  /** Returns true when the shard was closed and fully read, false on shutdown. */
  private async readShard(stream: string, shardId: string): Promise<boolean> {
    let lastSequence: string | undefined;
    let iterator: string | undefined;
    while (!this.isStopping()) {
      try {
        iterator ??= await this.reader.shardIterator(stream, shardId, lastSequence);
        const batch = await this.reader.getRecords(iterator);
        for (const record of batch.records) {
          const outcome = await this.handle(stream, shardId, record);
          if (outcome === 'stopped') return false; // not read past: re-read on restart
          lastSequence = record.sequenceNumber;
        }
        if (batch.next === undefined) return true;
        iterator = batch.next;
        await sleep(batch.records.length > 0 ? this.pause.busy : this.pause.idle);
      } catch (error) {
        if (this.isStopping()) return false;
        // Expired iterators and throttling both land here: resume after the last record.
        this.logger.warn({ err: error, shardId }, 'Reading Kinesis failed; resuming shortly');
        iterator = undefined;
        await sleep(this.pause.error);
      }
    }
    return false;
  }

  private async handle(
    stream: string,
    shardId: string,
    record: KinesisRecord,
  ): Promise<'done' | 'stopped'> {
    const attributes = {
      'messaging.system': 'aws_kinesis',
      'messaging.operation.type': 'process',
      'messaging.destination.name': stream,
      'messaging.destination.partition.id': shardId,
      'messaging.message.id': record.sequenceNumber,
    };
    const outcome = await inConsumerSpan(
      `process ${stream}`,
      traceparentOf(record.data),
      attributes,
      () => this.processor.process(record.data, () => this.isStopping()),
    );
    if (outcome === 'failed' && this.isStopping()) return 'stopped';
    if (outcome === 'invalid' || outcome === 'failed') {
      this.logger.error(
        { reason: outcome, shardId, sequenceNumber: record.sequenceNumber },
        'Skipping a telemetry record',
      );
    }
    return 'done';
  }

  /** A method, not the field: shutdown flips it while the loops await. */
  private isStopping(): boolean {
    return this.stopping;
  }
}
