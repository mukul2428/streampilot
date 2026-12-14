import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { TelemetryAggregator, telemetryEventSchema } from './aggregator';

export type RecordOutcome = 'counted' | 'duplicate' | 'invalid' | 'failed';

/** Tries per record before the consumer gives up on it. */
const MAX_ATTEMPTS = 5;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What both telemetry consumers (Kafka locally, Kinesis on AWS) do with one record:
 * validate it, count it with retries, and report the outcome. Each consumer decides what
 * to do with records that are invalid or keep failing. Also prunes the dedupe table once
 * an hour while any consumer runs.
 */
@Injectable()
export class TelemetryRecordProcessor implements OnApplicationShutdown {
  private readonly logger = new Logger(TelemetryRecordProcessor.name);
  private pruneTimer: NodeJS.Timeout | undefined;

  constructor(private readonly aggregator: TelemetryAggregator) {}

  /**
   * Handle one record's value; never throws. `isStopping` ends the retries early on
   * shutdown, so the record is left for the next run (it was not acknowledged).
   */
  async process(
    value: string | undefined,
    isStopping = (): boolean => false,
  ): Promise<RecordOutcome> {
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
        if (isStopping()) break;
        await sleep(Math.min(200 * 2 ** attempt, 5_000));
      }
    }
    return 'failed';
  }

  /** Start the hourly prune of processed ids; calling it again does nothing. */
  startPruning(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setInterval(() => {
      this.aggregator.pruneProcessed().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'Pruning processed telemetry ids failed');
      });
    }, PRUNE_EVERY_MS);
    this.pruneTimer.unref();
  }

  onApplicationShutdown(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }
}
