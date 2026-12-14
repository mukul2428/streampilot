import type { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { QUEUE_DEPTH_METRIC, watchQueueDepth } from './queue-metrics';

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
const provider = new MeterProvider({ readers: [reader] });

beforeAll(() => {
  metrics.setGlobalMeterProvider(provider);
});
afterAll(async () => {
  await provider.shutdown();
  metrics.disable();
});

/** A fake SQS client: depth per queue URL; unknown queues fail like an unreachable queue. */
function sqs(depths: Record<string, [visible: number, inFlight: number]>): SQSClient {
  return {
    send: (command: GetQueueAttributesCommand) => {
      const depth = depths[command.input.QueueUrl ?? ''];
      if (depth === undefined) return Promise.reject(new Error('NonExistentQueue'));
      return Promise.resolve({
        Attributes: {
          ApproximateNumberOfMessages: String(depth[0]),
          ApproximateNumberOfMessagesNotVisible: String(depth[1]),
        },
      });
    },
  } as unknown as SQSClient;
}

/** The points collected now for queues whose name starts with `prefix`. */
async function observed(prefix: string): Promise<Record<string, number>> {
  const { resourceMetrics } = await reader.collect();
  const points: Record<string, number> = {};
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== QUEUE_DEPTH_METRIC) continue;
      for (const point of metric.dataPoints) {
        const queue = String(point.attributes['messaging.destination.name']);
        if (!queue.startsWith(prefix)) continue;
        points[`${queue}/${String(point.attributes.state)}`] = point.value as number;
      }
    }
  }
  return points;
}

describe('queue depth metric', () => {
  const base = 'http://localhost:4566/000000000000';

  it('reports visible and in-flight messages of the queue, and its dead-letter queue', async () => {
    const url = `${base}/workflow-events`;
    const stop = watchQueueDepth(sqs({ [url]: [3, 1], [`${url}-dlq`]: [2, 0] }), url);
    try {
      expect(await observed('workflow-events')).toEqual({
        'workflow-events/visible': 3,
        'workflow-events/in_flight': 1,
        'workflow-events-dlq/visible': 2,
      });
    } finally {
      stop();
    }
  });

  it('skips a queue it cannot read instead of reporting zero', async () => {
    const url = `${base}/bff-events`;
    const stop = watchQueueDepth(sqs({ [url]: [0, 0] }), url);
    try {
      expect(await observed('bff-events')).toEqual({
        'bff-events/visible': 0,
        'bff-events/in_flight': 0,
      });
    } finally {
      stop();
    }
  });
});
