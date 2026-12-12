import { Logger } from '@nestjs/common';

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
 * Where telemetry goes. Phase 1 logs it; Phase 4 adds Kafka (local) and Kinesis
 * (AWS) implementations and a consumer that aggregates PlaybackDailyStats.
 * The player and the API never change: only the binding does.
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
