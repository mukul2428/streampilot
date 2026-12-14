import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { metrics, type ObservableGauge, type ObservableResult } from '@opentelemetry/api';

/**
 * Queue depth as a metric: `streampilot.queue.messages`, per queue and state.
 *
 * - `visible`: waiting to be received (a growing number means consumers fall behind),
 * - `in_flight`: received but not yet deleted (being handled, or about to be retried),
 * - the queue's dead-letter queue (`<queue>-dlq`) reports `visible` too, so poison
 *   messages show up on the dashboard instead of only in the AWS console.
 *
 * Read with GetQueueAttributes each time the metrics are collected (every 15 s). A queue
 * that cannot be read is skipped for that round. No-op without an OpenTelemetry SDK.
 */
const watched = new Map<string, SQSClient>();
let gauge: ObservableGauge | undefined;

export const QUEUE_DEPTH_METRIC = 'streampilot.queue.messages';

const queueName = (queueUrl: string): string => queueUrl.split('/').pop() ?? queueUrl;

async function observeQueue(
  result: ObservableResult,
  client: SQSClient,
  queueUrl: string,
  states: ('visible' | 'in_flight')[],
): Promise<void> {
  try {
    const { Attributes = {} } = await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    );
    const counts = {
      visible: Number(Attributes.ApproximateNumberOfMessages ?? 0),
      in_flight: Number(Attributes.ApproximateNumberOfMessagesNotVisible ?? 0),
    };
    for (const state of states) {
      result.observe(counts[state], {
        'messaging.system': 'aws_sqs',
        'messaging.destination.name': queueName(queueUrl),
        state,
      });
    }
  } catch {
    // Unreachable queue: report nothing this round rather than a misleading zero.
  }
}

async function collect(result: ObservableResult): Promise<void> {
  await Promise.all(
    [...watched].flatMap(([queueUrl, client]) => [
      observeQueue(result, client, queueUrl, ['visible', 'in_flight']),
      observeQueue(result, client, `${queueUrl}-dlq`, ['visible']),
    ]),
  );
}

/** Report the depth of `queueUrl` and its DLQ until the returned function is called. */
export function watchQueueDepth(client: SQSClient, queueUrl: string): () => void {
  if (gauge === undefined) {
    // Created on first use, after the service's SDK is installed (metrics has no proxy meter).
    gauge = metrics.getMeter('@streampilot/messaging').createObservableGauge(QUEUE_DEPTH_METRIC, {
      description: 'Messages in an SQS queue, by state',
      unit: '{message}',
    });
    gauge.addCallback(collect);
  }
  watched.set(queueUrl, client);
  return () => {
    watched.delete(queueUrl);
  };
}
