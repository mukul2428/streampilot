import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import { eventKeyOf, parseEvent, type StreamPilotEvent } from '@streampilot/contracts';
import { watchQueueDepth } from './queue-metrics';
import { inConsumerSpan } from './tracing';

export type EventHandler = (event: StreamPilotEvent) => Promise<void>;

/** pino-style logging, so a service can pass its own logger. */
export interface ConsumerLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

const silent: ConsumerLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface SqsEventConsumerOptions {
  client: SQSClient;
  queueUrl: string;
  handler: EventHandler;
  logger?: ConsumerLogger;
  /** Long polling: wait up to this long for messages before returning empty. */
  waitTimeSec?: number;
  maxMessages?: number;
  /** Pause after a failed receive (e.g. the queue is unreachable), so the loop does not spin. */
  errorBackoffMs?: number;
}

/**
 * Pulls events from an SQS queue and hands each to `handler`.
 *
 * Delivery is at least once:
 * - A message is deleted only after the handler succeeds.
 * - If the handler throws, the message becomes visible again after the queue's
 *   visibility timeout and is retried. After 5 receives, SQS moves it to the queue's
 *   dead-letter queue (configured in LocalStack/CDK), where it can be inspected.
 * - A message that is not a valid event is never deleted either, so it ends up in the
 *   DLQ instead of disappearing.
 *
 * Handlers must therefore be idempotent: use the envelope `id` to skip duplicates.
 */
export class SqsEventConsumer {
  private readonly logger: ConsumerLogger;
  private running = false;
  private loop: Promise<void> | undefined;
  private abort = new AbortController();
  private unwatch: (() => void) | undefined;

  constructor(private readonly options: SqsEventConsumerOptions) {
    this.logger = options.logger ?? silent;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.unwatch = watchQueueDepth(this.options.client, this.options.queueUrl);
    this.loop = this.run();
  }

  /** Stop polling and wait for the message being handled, if any. */
  async stop(): Promise<void> {
    this.running = false;
    this.unwatch?.();
    this.abort.abort();
    await this.loop;
  }

  /** Receive one batch and handle it. Returns the number of messages handled successfully. */
  async pollOnce(waitTimeSec = this.options.waitTimeSec ?? 20): Promise<number> {
    const { Messages = [] } = await this.options.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.options.queueUrl,
        MaxNumberOfMessages: this.options.maxMessages ?? 10,
        WaitTimeSeconds: waitTimeSec,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
      { abortSignal: this.abort.signal },
    );
    let handled = 0;
    // One at a time: simpler to reason about, and the volumes here are small.
    for (const message of Messages) {
      if (await this.handle(message)) handled += 1;
    }
    return handled;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (error) {
        if (this.abort.signal.aborted) break; // stop() aborted the long poll
        this.logger.warn({ err: error, queueUrl: this.options.queueUrl }, 'SQS receive failed');
        await sleep(this.options.errorBackoffMs ?? 5_000);
      }
    }
  }

  private async handle(message: Message): Promise<boolean> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    let event: StreamPilotEvent;
    try {
      event = eventFromBody(message.Body);
    } catch (error) {
      this.logger.error(
        { err: error, messageId: message.MessageId, receiveCount },
        'Invalid event on queue; leaving it for the dead-letter queue',
      );
      return false;
    }

    try {
      // Continues the producer's trace (the envelope's traceparent) across the queue.
      await inConsumerSpan(
        `process ${eventKeyOf(event)}`,
        event.traceparent,
        {
          'messaging.system': 'aws_sqs',
          'messaging.operation.type': 'process',
          'messaging.destination.name': this.options.queueUrl.split('/').pop() ?? '',
          'messaging.message.id': event.id,
          'messaging.sqs.receive_count': receiveCount,
        },
        () => this.options.handler(event),
      );
    } catch (error) {
      this.logger.warn(
        { err: error, eventId: event.id, type: event.type, receiveCount },
        'Event handler failed; the message will be retried',
      );
      return false;
    }

    await this.options.client.send(
      new DeleteMessageCommand({
        QueueUrl: this.options.queueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }),
    );
    this.logger.info({ eventId: event.id, type: event.type }, 'Event handled');
    return true;
  }
}

/**
 * EventBridge delivers `{ "detail-type": ..., "detail": <our envelope>, ... }` to SQS.
 * A message sent straight to the queue (tests, replays from the DLQ) is the envelope
 * itself. Both are accepted; the envelope is validated against its contract.
 */
export function eventFromBody(body: string | undefined): StreamPilotEvent {
  if (body === undefined) throw new Error('Empty message body');
  const parsed = JSON.parse(body) as unknown;
  const envelope =
    typeof parsed === 'object' && parsed !== null && 'detail' in parsed ? parsed.detail : parsed;
  return parseEvent(envelope);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
