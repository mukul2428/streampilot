import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { type RequestContext } from './context';
import {
  asEnum,
  Device,
  DeviceType,
  HeartbeatResult,
  Plan,
  PlaybackEventInput,
  PlaybackProgressInput,
  PlaybackSession,
  RegisterDeviceInput,
  Title,
  User,
  WatchProgress,
} from './models';

@Resolver()
export class UserResolver {
  @Query(() => User, { description: 'The signed-in user and their plan' })
  async me(@Context() ctx: RequestContext): Promise<User> {
    const { principal } = ctx;
    const profile = await ctx.downstream.profile(principal.userId, await ctx.internalToken());
    return {
      id: principal.userId,
      username: principal.username,
      name: principal.name ?? null,
      email: principal.email ?? null,
      roles: principal.roles,
      plan: asEnum(Plan, profile.plan, 'Plan'),
      maxStreams: profile.maxStreams,
      maxDevices: profile.maxDevices,
    };
  }

  @Query(() => [Device], { description: 'Devices registered to the signed-in user' })
  async myDevices(@Context() ctx: RequestContext): Promise<Device[]> {
    const devices = await ctx.downstream.devices(ctx.principal.userId, await ctx.internalToken());
    return devices.map((device) => ({
      id: device.deviceId,
      type: asEnum(DeviceType, device.deviceType, 'DeviceType'),
      name: device.name,
      registeredAt: device.registeredAt,
      lastSeen: device.lastSeen,
    }));
  }

  @Query(() => [WatchProgress], { description: 'Started but unfinished titles, most recent first' })
  async continueWatching(
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Context() ctx: RequestContext,
  ): Promise<WatchProgress[]> {
    const items = await ctx.downstream.progress(
      ctx.principal.userId,
      Math.min(Math.max(first, 1), 50),
      await ctx.internalToken(),
    );
    const titles = await ctx.loaders.title.loadMany(items.map((item) => item.titleId));
    return items.flatMap((item, index) => {
      const title = titles[index];
      // Skip titles that were unpublished since: they cannot be played anyway.
      if (!(title instanceof Title)) return [];
      const duration = item.durationSec ?? title.durationSec ?? null;
      return [
        {
          title,
          positionSec: item.positionSec,
          durationSec: duration,
          progress: duration ? Math.min(1, item.positionSec / duration) : 0,
          updatedAt: item.updatedAt,
        },
      ];
    });
  }

  @Mutation(() => Device, { description: 'Register this device (idempotent); max 5 per user' })
  async registerDevice(
    @Args('input') input: RegisterDeviceInput,
    @Context() ctx: RequestContext,
  ): Promise<Device> {
    const device = await ctx.downstream.registerDevice(
      ctx.principal.userId,
      { deviceId: input.deviceId, deviceType: input.type, name: input.name },
      await ctx.internalToken(),
    );
    return {
      id: device.deviceId,
      type: asEnum(DeviceType, device.deviceType, 'DeviceType'),
      name: device.name,
      registeredAt: device.registeredAt,
      lastSeen: device.lastSeen,
    };
  }

  @Mutation(() => Boolean, { description: 'Remove a device; stops any stream it is playing' })
  async removeDevice(
    @Args('deviceId', { type: () => ID }) deviceId: string,
    @Context() ctx: RequestContext,
  ): Promise<boolean> {
    await ctx.downstream.removeDevice(ctx.principal.userId, deviceId, await ctx.internalToken());
    return true;
  }
}

@Resolver()
export class PlaybackResolver {
  @Mutation(() => PlaybackSession, {
    description:
      'Start playback. Fails with NOT_ENTITLED, DEVICE_NOT_REGISTERED or CONCURRENCY_LIMIT_REACHED (details list the active streams).',
  })
  async startPlayback(
    @Args('titleId', { type: () => ID }) titleId: string,
    @Args('deviceId', { type: () => ID }) deviceId: string,
    @Context() ctx: RequestContext,
  ): Promise<PlaybackSession> {
    return ctx.downstream.startPlayback({ titleId, deviceId }, await ctx.internalToken());
  }

  @Mutation(() => HeartbeatResult, {
    description: 'Keep the stream slot and save progress. SESSION_EXPIRED means stop.',
  })
  async playbackHeartbeat(
    @Args('sessionId', { type: () => ID }) sessionId: string,
    @Args('input') input: PlaybackProgressInput,
    @Context() ctx: RequestContext,
  ): Promise<HeartbeatResult> {
    return ctx.downstream.heartbeat(
      sessionId,
      { titleId: input.titleId, positionSec: input.positionSec, durationSec: input.durationSec },
      await ctx.internalToken(),
    );
  }

  @Mutation(() => Boolean, {
    description: 'Player telemetry: buffering, errors, bitrate changes, completion',
  })
  async reportPlaybackEvent(
    @Args('sessionId', { type: () => ID }) sessionId: string,
    @Args('input') input: PlaybackEventInput,
    @Context() ctx: RequestContext,
  ): Promise<boolean> {
    await ctx.downstream.playbackEvent(
      sessionId,
      {
        type: input.type,
        titleId: input.titleId,
        positionSec: input.positionSec,
        durationSec: input.durationSec,
        bitrateKbps: input.bitrateKbps,
        bufferingMs: input.bufferingMs,
        errorCode: input.errorCode,
      },
      await ctx.internalToken(),
    );
    return true;
  }

  @Mutation(() => Boolean, {
    description: 'Stop playback, saving the final position, and free the stream slot',
  })
  async stopPlayback(
    @Args('sessionId', { type: () => ID }) sessionId: string,
    @Args('input', { type: () => PlaybackProgressInput, nullable: true })
    input: PlaybackProgressInput | undefined,
    @Context() ctx: RequestContext,
  ): Promise<boolean> {
    await ctx.downstream.stopPlayback(
      sessionId,
      input
        ? { titleId: input.titleId, positionSec: input.positionSec, durationSec: input.durationSec }
        : {},
      await ctx.internalToken(),
    );
    return true;
  }
}
