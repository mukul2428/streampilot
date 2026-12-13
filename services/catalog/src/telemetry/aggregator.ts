import { Inject, Injectable, Logger } from '@nestjs/common';
import { createEvent, EVENT_SOURCES } from '@streampilot/contracts';
import { type EventPublisher } from '@streampilot/messaging';
import { z } from 'zod';
import { CATALOG_ENV, type CatalogEnv } from '../env';
import { EVENT_PUBLISHER } from '../events';
import { type Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma.service';

/**
 * One player event as the playback service writes it to Kafka (`playback.events`).
 * Validated here because the topic is a boundary between services.
 */
export const telemetryEventSchema = z.object({
  eventId: z.uuid(),
  type: z.enum(['START', 'HEARTBEAT', 'BUFFERING', 'ERROR', 'COMPLETE', 'BITRATE_CHANGE']),
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  titleId: z.uuid(),
  deviceId: z.string().optional(),
  positionSec: z.number().nonnegative().optional(),
  bitrateKbps: z.number().int().positive().optional(),
  startupMs: z.number().int().nonnegative().optional(),
  bufferingMs: z.number().int().nonnegative().optional(),
  errorCode: z.string().min(1).max(64).optional(),
  occurredAt: z.iso.datetime(),
});

export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;

/** Kafka keeps messages 7 days; an event older than that can never be redelivered. */
const DEDUPE_RETENTION_DAYS = 8;

/** The UTC day an event belongs to, as a DATE value. */
export function utcDay(isoTime: string): Date {
  return new Date(`${isoTime.slice(0, 10)}T00:00:00.000Z`);
}

/**
 * Turns player events into the daily rows that analytics read (PlaybackDailyStats and
 * PlaybackErrorDailyStats), and raises PlaybackError.v1 when a title's error rate spikes.
 *
 * Each event is applied in its own transaction together with its id in
 * ProcessedPlaybackEvent, so a redelivered event (Kafka is at least once) is skipped
 * instead of being counted twice.
 */
@Injectable()
export class TelemetryAggregator {
  private readonly logger = new Logger(TelemetryAggregator.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
    @Inject(CATALOG_ENV) private readonly env: CatalogEnv,
  ) {}

  /** Returns false when the event was already counted. */
  async apply(event: TelemetryEvent): Promise<boolean> {
    const counted = await this.prisma.$transaction(async (tx) => {
      const inserted = await tx.$executeRaw`
        INSERT INTO "ProcessedPlaybackEvent" ("eventId") VALUES (${event.eventId}::uuid)
        ON CONFLICT DO NOTHING`;
      if (inserted === 0) return false;
      await this.count(tx, event);
      return true;
    });

    if (counted && event.type === 'ERROR') {
      await this.alertIfSpiking(event.titleId, utcDay(event.occurredAt));
    }
    return counted;
  }

  /** Forget processed ids older than the topic can redeliver. */
  async pruneProcessed(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - DEDUPE_RETENTION_DAYS * 86_400_000);
    const { count } = await this.prisma.processedPlaybackEvent.deleteMany({
      where: { processedAt: { lt: before } },
    });
    return count;
  }

  private async count(tx: Prisma.TransactionClient, event: TelemetryEvent): Promise<void> {
    const date = utcDay(event.occurredAt);
    const { titleId } = event;

    switch (event.type) {
      case 'START': {
        // Running average of startup time over all starts of the day.
        const startup = event.startupMs ?? 0;
        await tx.$executeRaw`
          INSERT INTO "PlaybackDailyStats" ("titleId", date, starts, "avgStartupMs")
          VALUES (${titleId}::uuid, ${date}::date, 1, ${startup})
          ON CONFLICT ("titleId", date) DO UPDATE SET
            "avgStartupMs" = ROUND((("PlaybackDailyStats"."avgStartupMs"::bigint
              * "PlaybackDailyStats".starts) + ${startup}) / ("PlaybackDailyStats".starts + 1.0)),
            starts = "PlaybackDailyStats".starts + 1`;
        break;
      }
      case 'COMPLETE':
        await tx.$executeRaw`
          INSERT INTO "PlaybackDailyStats" ("titleId", date, completes)
          VALUES (${titleId}::uuid, ${date}::date, 1)
          ON CONFLICT ("titleId", date) DO UPDATE SET
            completes = "PlaybackDailyStats".completes + 1`;
        break;
      case 'ERROR': {
        const code = event.errorCode ?? 'UNKNOWN';
        await tx.$executeRaw`
          INSERT INTO "PlaybackDailyStats" ("titleId", date, errors)
          VALUES (${titleId}::uuid, ${date}::date, 1)
          ON CONFLICT ("titleId", date) DO UPDATE SET
            errors = "PlaybackDailyStats".errors + 1`;
        await tx.$executeRaw`
          INSERT INTO "PlaybackErrorDailyStats" ("titleId", date, "errorCode", count)
          VALUES (${titleId}::uuid, ${date}::date, ${code}, 1)
          ON CONFLICT ("titleId", date, "errorCode") DO UPDATE SET
            count = "PlaybackErrorDailyStats".count + 1`;
        break;
      }
      case 'HEARTBEAT':
      case 'BITRATE_CHANGE': {
        if (event.bitrateKbps === undefined) return;
        const kbps = event.bitrateKbps;
        await tx.$executeRaw`
          INSERT INTO "PlaybackDailyStats" ("titleId", date, "avgBitrateKbps", "bitrateSamples")
          VALUES (${titleId}::uuid, ${date}::date, ${kbps}, 1)
          ON CONFLICT ("titleId", date) DO UPDATE SET
            "avgBitrateKbps" = ROUND((("PlaybackDailyStats"."avgBitrateKbps"::bigint
              * "PlaybackDailyStats"."bitrateSamples") + ${kbps})
              / ("PlaybackDailyStats"."bitrateSamples" + 1.0)),
            "bitrateSamples" = "PlaybackDailyStats"."bitrateSamples" + 1`;
        break;
      }
      case 'BUFFERING':
        // The rebuffer ratio needs watch time, which the player does not report yet:
        // buffering events are kept on the topic but not aggregated.
        break;
    }
  }

  /**
   * Publish PlaybackError.v1 the first time a title's error rate today reaches the
   * threshold (with enough starts to mean something). At most one alert per title a day.
   */
  private async alertIfSpiking(titleId: string, date: Date): Promise<void> {
    const stats = await this.prisma.playbackDailyStats.findUnique({
      where: { titleId_date: { titleId, date } },
    });
    if (!stats || stats.starts < this.env.PLAYBACK_ALERT_MIN_STARTS) return;
    const errorRate = stats.errors / stats.starts;
    if (errorRate < this.env.PLAYBACK_ALERT_ERROR_RATE) return;

    const claimed = await this.prisma.$executeRaw`
      INSERT INTO "PlaybackAlert" ("titleId", date, "errorRate")
      VALUES (${titleId}::uuid, ${date}::date, ${errorRate})
      ON CONFLICT DO NOTHING`;
    if (claimed === 0) return;

    const codes = await this.prisma.playbackErrorDailyStats.findMany({
      where: { titleId, date },
      orderBy: { count: 'desc' },
      take: 10,
    });
    try {
      await this.events.publish(
        createEvent(
          'PlaybackError.v1',
          {
            titleId,
            windowStart: date.toISOString(),
            windowEnd: new Date().toISOString(),
            starts: stats.starts,
            errors: stats.errors,
            errorRate: Math.min(1, errorRate),
            threshold: this.env.PLAYBACK_ALERT_ERROR_RATE,
            topErrorCodes: codes.map((row) => ({ code: row.errorCode, count: row.count })),
          },
          { source: EVENT_SOURCES.catalog },
        ),
      );
      this.logger.warn({ titleId, errorRate }, 'Playback error rate alert raised');
    } catch (error) {
      this.logger.error({ err: error, titleId }, 'Could not publish PlaybackError.v1');
    }
  }
}
