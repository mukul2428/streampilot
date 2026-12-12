import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { PLAYBACK_EVENT_TYPES, type PlaybackEventType } from './telemetry';

const MAX_POSITION_SEC = 24 * 3600;

export class StartSessionDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() titleId: string;
  @ApiProperty() @Matches(/^[A-Za-z0-9_-]{8,64}$/) deviceId: string;
}

export class PlaybackSessionDto {
  @ApiProperty({ format: 'uuid' }) sessionId: string;
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty({ description: 'HLS manifest URL for the player' }) manifestUrl: string;
  @ApiProperty() heartbeatIntervalSec: number;
  @ApiProperty({ format: 'date-time' }) expiresAt: string;
  @ApiProperty({ description: 'Where to resume, in seconds (0 = from the start)' })
  resumePositionSec: number;
}

export class HeartbeatDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() titleId: string;

  @ApiProperty() @IsNumber() @Min(0) @Max(MAX_POSITION_SEC) positionSec: number;

  @ApiPropertyOptional({ description: 'Total duration, as the player knows it' })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(MAX_POSITION_SEC)
  durationSec?: number;
}

export class HeartbeatResponseDto {
  @ApiProperty({ format: 'date-time' }) expiresAt: string;
  @ApiProperty() heartbeatIntervalSec: number;
}

export class PlaybackEventDto {
  @ApiProperty({ enum: PLAYBACK_EVENT_TYPES })
  @IsEnum(PLAYBACK_EVENT_TYPES)
  type: PlaybackEventType;
  @ApiProperty({ format: 'uuid' }) @IsUUID() titleId: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^[A-Za-z0-9_-]{8,64}$/) deviceId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_POSITION_SEC)
  positionSec?: number;
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(MAX_POSITION_SEC)
  durationSec?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(200_000) bitrateKbps?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(600_000) startupMs?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(3_600_000) bufferingMs?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) errorCode?: string;
}

export class StopSessionQuery {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'With positionSec, saves the final position',
  })
  @IsOptional()
  @IsUUID()
  titleId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(MAX_POSITION_SEC)
  positionSec?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(MAX_POSITION_SEC)
  durationSec?: number;
}

export class WatchProgressDto {
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty() positionSec: number;
  @ApiPropertyOptional() durationSec?: number;
  @ApiProperty() completed: boolean;
  @ApiProperty({ format: 'date-time' }) updatedAt: string;
}

export class ProgressQuery {
  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;
}
