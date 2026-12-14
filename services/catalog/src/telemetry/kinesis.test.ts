import type { CatalogEnv } from '../env';
import {
  type KinesisReader,
  type KinesisRecord,
  KinesisTelemetryConsumer,
  traceparentOf,
} from './kinesis';
import type { RecordOutcome, TelemetryRecordProcessor } from './processor';

interface FakeShard {
  records: string[];
  /** A closed shard (after a reshard) ends; an open one keeps returning empty batches. */
  closed?: boolean;
}

/**
 * An in-memory stream. Iterators are "<shard>@<position>"; each read returns up to two
 * records. `failReads` makes that many getRecords calls throw first (an expired iterator).
 */
function fakeStream(shards: Record<string, FakeShard>, failReads = 0) {
  const calls = { iterators: [] as string[], reads: 0, closed: false };
  let failuresLeft = failReads;
  const reader: KinesisReader = {
    listShards: () => Promise.resolve(Object.keys(shards)),
    shardIterator(_stream, shardId, afterSequence) {
      calls.iterators.push(`${shardId} after ${afterSequence ?? 'start'}`);
      const position = afterSequence === undefined ? 0 : Number(afterSequence.split('-')[1]) + 1;
      return Promise.resolve(`${shardId}@${position}`);
    },
    getRecords(iterator) {
      calls.reads += 1;
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return Promise.reject(new Error('ExpiredIteratorException'));
      }
      const [shardId = '', at = '0'] = iterator.split('@');
      const shard = shards[shardId] ?? { records: [] };
      const position = Number(at);
      const records: KinesisRecord[] = shard.records
        .slice(position, position + 2)
        .map((data, index) => ({ sequenceNumber: `${shardId}-${position + index}`, data }));
      const end = position + records.length;
      const done = shard.closed === true && end >= shard.records.length;
      return Promise.resolve({
        records,
        ...(done ? {} : { next: `${shardId}@${end}` }),
      });
    },
    close() {
      calls.closed = true;
    },
  };
  return { reader, calls };
}

/** A processor that records what it saw and signals once it has seen `expected` records. */
function fakeProcessor(expected: number, outcome = (_: string): RecordOutcome => 'counted') {
  const seen: string[] = [];
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const processor = {
    process(value: string | undefined): Promise<RecordOutcome> {
      seen.push(value ?? '');
      if (seen.length === expected) resolveDone();
      return Promise.resolve(outcome(value ?? ''));
    },
    startPruning: jest.fn(),
  };
  return { processor: processor as unknown as TelemetryRecordProcessor, seen, done };
}

function consumerFor(
  reader: KinesisReader,
  processor: TelemetryRecordProcessor,
  stream: string | null = 'playback-events',
): KinesisTelemetryConsumer {
  const env = { KINESIS_STREAM_NAME: stream ?? undefined } as CatalogEnv;
  const consumer = new KinesisTelemetryConsumer(processor, env, reader);
  Object.assign(consumer.pause, { busy: 0, idle: 0, error: 0 });
  return consumer;
}

describe('KinesisTelemetryConsumer', () => {
  it('reads every shard from the oldest record, in order', async () => {
    const { reader, calls } = fakeStream({
      'shard-a': { records: ['a0', 'a1', 'a2'] },
      'shard-b': { records: ['b0'] },
    });
    const { processor, seen, done } = fakeProcessor(4);
    const consumer = consumerFor(reader, processor);

    consumer.onApplicationBootstrap();
    await done;
    await consumer.onApplicationShutdown();

    expect(seen.filter((value) => value.startsWith('a'))).toEqual(['a0', 'a1', 'a2']);
    expect(seen).toContain('b0');
    expect(calls.iterators).toEqual(['shard-a after start', 'shard-b after start']);
    expect(calls.closed).toBe(true);
  });

  it('resumes after the last record it handled when a read fails', async () => {
    const { reader, calls } = fakeStream({ 'shard-a': { records: ['a0', 'a1', 'a2'] } }, 1);
    const { processor, seen, done } = fakeProcessor(3);
    const consumer = consumerFor(reader, processor);

    consumer.onApplicationBootstrap();
    await done;
    await consumer.onApplicationShutdown();

    expect(seen).toEqual(['a0', 'a1', 'a2']);
    expect(calls.iterators).toEqual(['shard-a after start', 'shard-a after start']);
  });

  it('reads a closed shard to its end once, while open shards keep going', async () => {
    const { reader, calls } = fakeStream({
      parent: { records: ['p0'], closed: true },
      child: { records: ['c0', 'c1'] },
    });
    const { processor, seen, done } = fakeProcessor(3);
    const consumer = consumerFor(reader, processor);

    consumer.onApplicationBootstrap();
    await done;
    await consumer.onApplicationShutdown();

    expect(seen.filter((value) => value === 'p0')).toHaveLength(1);
    expect(calls.iterators.filter((entry) => entry.startsWith('parent'))).toHaveLength(1);
  });

  it('skips records that are invalid instead of stopping the shard', async () => {
    const { reader } = fakeStream({ 'shard-a': { records: ['bad', 'a1'] } });
    const { processor, seen, done } = fakeProcessor(2, (value) =>
      value === 'bad' ? 'invalid' : 'counted',
    );
    const consumer = consumerFor(reader, processor);

    consumer.onApplicationBootstrap();
    await done;
    await consumer.onApplicationShutdown();

    expect(seen).toEqual(['bad', 'a1']);
  });

  it('stays off without a stream name', async () => {
    const { reader, calls } = fakeStream({});
    const { processor } = fakeProcessor(1);
    const consumer = consumerFor(reader, processor, null);

    consumer.onApplicationBootstrap();
    await consumer.onApplicationShutdown();

    expect(calls.reads).toBe(0);
    expect(processor.startPruning).not.toHaveBeenCalled();
  });
});

describe('traceparentOf', () => {
  it('reads the traceparent field the playback service adds', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    expect(traceparentOf(JSON.stringify({ type: 'START', traceparent }))).toBe(traceparent);
    expect(traceparentOf(JSON.stringify({ type: 'START' }))).toBeUndefined();
    expect(traceparentOf(JSON.stringify({ traceparent: 7 }))).toBeUndefined();
    expect(traceparentOf('not json')).toBeUndefined();
  });
});
