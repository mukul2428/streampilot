import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { type Principal } from '@streampilot/auth';
import { DomainError } from '@streampilot/nest-kit';
import { DownstreamClients } from './clients';
import { ManifestResolver, UnknownMediaError } from './media';
import {
  type HeartbeatDto,
  type HeartbeatResponseDto,
  type PlaybackEventDto,
  type PlaybackSessionDto,
  type StartSessionDto,
  type StopSessionQuery,
  type WatchProgressDto,
} from './playback.dto';
import { ProgressRepository, resumePosition } from './progress.repository';
import {
  TELEMETRY_PUBLISHER,
  type PlaybackTelemetryEvent,
  type TelemetryPublisher,
} from './telemetry';

@Injectable()
export class PlaybackService {
  private readonly logger = new Logger(PlaybackService.name);

  constructor(
    private readonly clients: DownstreamClients,
    private readonly manifests: ManifestResolver,
    private readonly progress: ProgressRepository,
    @Inject(TELEMETRY_PUBLISHER) private readonly telemetry: TelemetryPublisher,
  ) {}

  /**
   * Start playback:
   *  1. catalog: the title exists, is visible to this user, and has media;
   *  2. entitlement: the user may watch it on this device, and a stream slot is free;
   *  3. resolve the manifest URL and the resume position.
   * A 403/404/409 from a dependency reaches the client unchanged, code included.
   */
  async start(
    principal: Principal,
    dto: StartSessionDto,
    token: string,
  ): Promise<PlaybackSessionDto> {
    const title = await this.clients.getTitle(dto.titleId, token);
    if (title.type === 'SERIES' || title.mediaKey === null) {
      throw new DomainError(
        'NOT_PLAYABLE',
        title.type === 'SERIES' ? 'Play an episode of this series' : 'This title has no video yet',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // Resolve the URL before taking a stream slot: a bad media key must not hold one.
    let manifestUrl: string;
    try {
      manifestUrl = await this.manifests.resolve(title.mediaKey);
    } catch (error) {
      if (error instanceof UnknownMediaError) {
        throw new DomainError(
          'NOT_PLAYABLE',
          'This title’s video is unavailable',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      throw error;
    }

    const session = await this.clients.acquire(
      principal.userId,
      {
        titleId: dto.titleId,
        deviceId: dto.deviceId,
        ...(title.parentId ? { parentTitleId: title.parentId } : {}),
      },
      token,
    );
    const saved = await this.progress.get(principal.userId, dto.titleId);

    await this.publish(principal, session.sessionId, {
      type: 'START',
      titleId: dto.titleId,
      deviceId: dto.deviceId,
    });
    return {
      sessionId: session.sessionId,
      titleId: dto.titleId,
      manifestUrl,
      heartbeatIntervalSec: session.heartbeatIntervalSec,
      expiresAt: session.expiresAt,
      resumePositionSec: resumePosition(saved),
    };
  }

  /** Keep the stream slot and record progress. 410 SESSION_EXPIRED tells the player to stop. */
  async heartbeat(
    principal: Principal,
    sessionId: string,
    dto: HeartbeatDto,
    token: string,
  ): Promise<HeartbeatResponseDto> {
    const session = await this.clients.heartbeat(principal.userId, sessionId, token);
    if (session.titleId !== dto.titleId) {
      throw new DomainError(
        'SESSION_TITLE_MISMATCH',
        'This session plays another title',
        HttpStatus.CONFLICT,
      );
    }
    await this.progress.save(principal.userId, {
      titleId: dto.titleId,
      positionSec: dto.positionSec,
      ...(dto.durationSec === undefined ? {} : { durationSec: dto.durationSec }),
    });
    await this.publish(principal, sessionId, {
      type: 'HEARTBEAT',
      titleId: dto.titleId,
      positionSec: dto.positionSec,
    });
    return { expiresAt: session.expiresAt, heartbeatIntervalSec: session.heartbeatIntervalSec };
  }

  async event(principal: Principal, sessionId: string, dto: PlaybackEventDto): Promise<void> {
    if (dto.type === 'COMPLETE') {
      await this.progress.save(principal.userId, {
        titleId: dto.titleId,
        positionSec: dto.positionSec ?? dto.durationSec ?? 0,
        ...(dto.durationSec === undefined ? {} : { durationSec: dto.durationSec }),
        completed: true,
      });
    }
    const { durationSec: _duration, ...fields } = dto;
    await this.publish(principal, sessionId, fields);
  }

  /** Stop: save the final position (when given) and free the stream slot. Idempotent. */
  async stop(
    principal: Principal,
    sessionId: string,
    query: StopSessionQuery,
    token: string,
  ): Promise<void> {
    if (query.titleId !== undefined && query.positionSec !== undefined) {
      await this.progress.save(principal.userId, {
        titleId: query.titleId,
        positionSec: query.positionSec,
        ...(query.durationSec === undefined ? {} : { durationSec: query.durationSec }),
      });
    }
    await this.clients.release(principal.userId, sessionId, token);
  }

  async continueWatching(userId: string, limit: number): Promise<WatchProgressDto[]> {
    return this.progress.inProgress(userId, limit);
  }

  private async publish(
    principal: Principal,
    sessionId: string,
    event: Omit<PlaybackTelemetryEvent, 'eventId' | 'sessionId' | 'userId' | 'occurredAt'>,
  ): Promise<void> {
    try {
      await this.telemetry.publish([
        {
          ...event,
          eventId: randomUUID(),
          sessionId,
          userId: principal.userId,
          occurredAt: new Date().toISOString(),
        },
      ]);
    } catch (error) {
      // Telemetry must never break playback.
      this.logger.warn({ err: error }, 'Telemetry publish failed');
    }
  }
}
