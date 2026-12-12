import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  assertCanActFor,
  CurrentPrincipal,
  ForwardedInternalToken,
  type Principal,
} from '@streampilot/auth';
import {
  HeartbeatDto,
  HeartbeatResponseDto,
  PlaybackEventDto,
  PlaybackSessionDto,
  ProgressQuery,
  StartSessionDto,
  StopSessionQuery,
  WatchProgressDto,
} from './playback.dto';
import { PlaybackService } from './playback.service';

@ApiTags('playback')
@Controller()
export class PlaybackController {
  constructor(private readonly playback: PlaybackService) {}

  @Post('sessions')
  @ApiOperation({
    summary: 'Start playback: entitlement + concurrency check, manifest URL, resume point',
  })
  @ApiOkResponse({ type: PlaybackSessionDto })
  start(
    @Body() dto: StartSessionDto,
    @CurrentPrincipal() principal: Principal,
    @ForwardedInternalToken() token: string,
  ): Promise<PlaybackSessionDto> {
    return this.playback.start(principal, dto, token);
  }

  @Post('sessions/:sessionId/heartbeat')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: HeartbeatResponseDto })
  heartbeat(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: HeartbeatDto,
    @CurrentPrincipal() principal: Principal,
    @ForwardedInternalToken() token: string,
  ): Promise<HeartbeatResponseDto> {
    return this.playback.heartbeat(principal, sessionId, dto, token);
  }

  @Post('sessions/:sessionId/events')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Player telemetry (buffering, errors, bitrate changes, completion)' })
  async event(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: PlaybackEventDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<void> {
    await this.playback.event(principal, sessionId, dto);
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async stop(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Query() query: StopSessionQuery,
    @CurrentPrincipal() principal: Principal,
    @ForwardedInternalToken() token: string,
  ): Promise<void> {
    await this.playback.stop(principal, sessionId, query, token);
  }

  @Get('users/:userId/progress')
  @ApiOperation({ summary: 'Continue watching: started, unfinished titles, most recent first' })
  @ApiOkResponse({ type: [WatchProgressDto] })
  progress(
    @Param('userId') userId: string,
    @Query() query: ProgressQuery,
    @CurrentPrincipal() principal: Principal,
  ): Promise<WatchProgressDto[]> {
    assertCanActFor(principal, userId);
    return this.playback.continueWatching(userId, query.limit);
  }
}
