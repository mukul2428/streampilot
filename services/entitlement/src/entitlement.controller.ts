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
  Put,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { assertCanActFor, CurrentPrincipal, Roles, type Principal } from '@streampilot/auth';
import { type Response } from 'express';
import {
  AcquireSessionDto,
  CheckRequestDto,
  CheckResponseDto,
  DeviceDto,
  DeviceParams,
  EntitlementsDto,
  GrantDto,
  ProfileDto,
  RegisterDeviceDto,
  SessionDto,
  SetPlanDto,
} from './entitlement.dto';
import { EntitlementService } from './entitlement.service';

/**
 * Every route is scoped to a user. The caller (identified by the internal token)
 * may act only for themselves, unless they are an admin.
 */
@ApiTags('entitlement')
@Controller()
export class EntitlementController {
  constructor(private readonly service: EntitlementService) {}

  @Post('check')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Which of these titles may the user watch (optionally on this device)?',
  })
  @ApiOkResponse({ type: CheckResponseDto })
  check(
    @Body() dto: CheckRequestDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<CheckResponseDto> {
    assertCanActFor(principal, dto.userId);
    return this.service.check(dto.userId, dto.titleIds, dto.deviceId);
  }

  @Get('users/:userId/profile')
  @ApiOkResponse({ type: ProfileDto })
  profile(
    @Param('userId') userId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ProfileDto> {
    assertCanActFor(principal, userId);
    return this.service.profile(userId);
  }

  @Put('users/:userId/plan')
  @Roles('admin')
  @ApiOperation({ summary: 'Change a user’s plan (admin)' })
  @ApiOkResponse({ type: ProfileDto })
  setPlan(@Param('userId') userId: string, @Body() dto: SetPlanDto): Promise<ProfileDto> {
    return this.service.setPlan(userId, dto.plan);
  }

  @Get('users/:userId/entitlements')
  @ApiOkResponse({ type: EntitlementsDto })
  entitlements(
    @Param('userId') userId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<EntitlementsDto> {
    assertCanActFor(principal, userId);
    return this.service.entitlements(userId);
  }

  @Post('users/:userId/grants')
  @Roles('admin')
  @ApiOperation({ summary: 'Grant one title to a user, e.g. a promotion (admin)' })
  @ApiOkResponse({ type: EntitlementsDto })
  grant(@Param('userId') userId: string, @Body() dto: GrantDto): Promise<EntitlementsDto> {
    return this.service.grant(userId, dto);
  }

  @Get('users/:userId/devices')
  @ApiOkResponse({ type: [DeviceDto] })
  devices(
    @Param('userId') userId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<DeviceDto[]> {
    assertCanActFor(principal, userId);
    return this.service.devices(userId);
  }

  @Put('users/:userId/devices/:deviceId')
  @ApiOperation({
    summary: 'Register a device, or refresh it (idempotent). 201 when new, 200 when known.',
  })
  @ApiOkResponse({ type: DeviceDto })
  async registerDevice(
    @Param() params: DeviceParams,
    @Body() dto: RegisterDeviceDto,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DeviceDto> {
    assertCanActFor(principal, params.userId);
    const { device, created } = await this.service.registerDevice(
      params.userId,
      params.deviceId,
      dto,
    );
    response.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return device;
  }

  @Delete('users/:userId/devices/:deviceId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeDevice(
    @Param() params: DeviceParams,
    @CurrentPrincipal() principal: Principal,
  ): Promise<void> {
    assertCanActFor(principal, params.userId);
    await this.service.removeDevice(params.userId, params.deviceId);
  }

  @Get('users/:userId/sessions')
  @ApiOperation({ summary: 'Streams playing right now' })
  @ApiOkResponse({ type: [SessionDto] })
  sessions(
    @Param('userId') userId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SessionDto[]> {
    assertCanActFor(principal, userId);
    return this.service.sessions(userId);
  }

  @Post('users/:userId/sessions')
  @ApiOperation({ summary: 'Acquire a stream slot: checks entitlement, device and concurrency' })
  @ApiOkResponse({ type: SessionDto })
  acquire(
    @Param('userId') userId: string,
    @Body() dto: AcquireSessionDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SessionDto> {
    assertCanActFor(principal, userId);
    return this.service.acquire(userId, dto);
  }

  @Post('users/:userId/sessions/:sessionId/heartbeat')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: SessionDto })
  heartbeat(
    @Param('userId') userId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SessionDto> {
    assertCanActFor(principal, userId);
    return this.service.heartbeat(userId, sessionId);
  }

  @Delete('users/:userId/sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async release(
    @Param('userId') userId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<void> {
    assertCanActFor(principal, userId);
    await this.service.release(userId, sessionId);
  }
}
