import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DomainError } from '@streampilot/nest-kit';
import {
  type AcquireSessionDto,
  type CheckResponseDto,
  type DeviceDto,
  type EntitlementsDto,
  type GrantDto,
  type ProfileDto,
  type RegisterDeviceDto,
  type SessionDto,
} from './entitlement.dto';
import { ENTITLEMENT_ENV, type EntitlementEnv } from './env';
import {
  DeviceLimitError,
  DeviceOwnedElsewhereError,
  EntitlementRepository,
  SlotTakenError,
  type Profile,
} from './repository';
import {
  decide,
  isSlotActive,
  MAX_DEVICES,
  MAX_STREAMS,
  slotCandidates,
  type Plan,
  type StreamSlot,
} from './rules';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

@Injectable()
export class EntitlementService {
  private readonly logger = new Logger(EntitlementService.name);

  constructor(
    private readonly repository: EntitlementRepository,
    @Inject(ENTITLEMENT_ENV) private readonly env: EntitlementEnv,
  ) {}

  async profile(userId: string): Promise<ProfileDto> {
    return this.toProfileDto(
      await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN),
    );
  }

  async setPlan(userId: string, plan: Plan): Promise<ProfileDto> {
    return this.toProfileDto(await this.repository.setPlan(userId, plan, this.env.DEFAULT_PLAN));
  }

  async entitlements(userId: string): Promise<EntitlementsDto> {
    const profile = await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN);
    const { grants } = await this.repository.loadUser(userId);
    return { plan: profile.plan, grants };
  }

  async grant(userId: string, grant: GrantDto): Promise<EntitlementsDto> {
    await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN);
    await this.repository.putGrant(userId, grant);
    return this.entitlements(userId);
  }

  /** Batch check: one profile read and one partition query, whatever the number of titles. */
  async check(userId: string, titleIds: string[], deviceId?: string): Promise<CheckResponseDto> {
    // One Query reads the profile with the grants and devices; only a first-time user needs a
    // second call to create the profile.
    const user = await this.repository.loadUser(userId);
    const { grants, devices } = user;
    const profile =
      user.profile ?? (await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN));
    const now = new Date();
    const deviceRegistered =
      deviceId === undefined ? undefined : devices.some((device) => device.deviceId === deviceId);
    return {
      plan: profile.plan,
      results: titleIds.map((titleId) =>
        decide({
          titleId,
          plan: profile.plan,
          grants,
          now,
          ...(deviceRegistered === undefined ? {} : { deviceRegistered }),
        }),
      ),
    };
  }

  async devices(userId: string): Promise<DeviceDto[]> {
    const { devices } = await this.repository.loadUser(userId);
    return devices.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }

  async registerDevice(
    userId: string,
    deviceId: string,
    dto: RegisterDeviceDto,
  ): Promise<{ device: DeviceDto; created: boolean }> {
    await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN);
    try {
      return await this.repository.upsertDevice(
        userId,
        { deviceId, deviceType: dto.deviceType, name: dto.name },
        MAX_DEVICES,
      );
    } catch (error) {
      if (error instanceof DeviceLimitError) {
        throw new DomainError(
          'DEVICE_LIMIT_REACHED',
          `You can register up to ${MAX_DEVICES} devices. Remove one to add this device.`,
          HttpStatus.CONFLICT,
          { maxDevices: MAX_DEVICES },
        );
      }
      if (error instanceof DeviceOwnedElsewhereError) {
        throw new DomainError(
          'DEVICE_REGISTERED_TO_ANOTHER_USER',
          'This device is registered to another account',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  /** Remove a device and stop any stream it holds. */
  async removeDevice(userId: string, deviceId: string): Promise<void> {
    const removed = await this.repository.deleteDevice(userId, deviceId);
    if (!removed) {
      throw new DomainError(
        'DEVICE_NOT_FOUND',
        'No such device on this account',
        HttpStatus.NOT_FOUND,
      );
    }
    const { slots } = await this.repository.loadUser(userId);
    await Promise.all(
      slots
        .filter((slot) => slot.deviceId === deviceId)
        .map((slot) => this.repository.releaseSlot(userId, slot)),
    );
  }

  async sessions(userId: string): Promise<SessionDto[]> {
    const { slots } = await this.repository.loadUser(userId);
    const now = nowSeconds();
    return slots.filter((slot) => isSlotActive(slot, now)).map((slot) => this.toSessionDto(slot));
  }

  /**
   * Start a stream: entitled for the title, device registered, and a free stream
   * slot under the plan's limit. Each condition fails with its own error code so
   * the player can say exactly what is wrong.
   */
  async acquire(userId: string, dto: AcquireSessionDto): Promise<SessionDto> {
    const profile = await this.repository.getOrCreateProfile(userId, this.env.DEFAULT_PLAN);
    const { grants, devices, slots } = await this.repository.loadUser(userId);

    const decision = decide({
      titleId: dto.titleId,
      ...(dto.parentTitleId === undefined ? {} : { parentTitleId: dto.parentTitleId }),
      plan: profile.plan,
      grants,
      now: new Date(),
      deviceRegistered: devices.some((device) => device.deviceId === dto.deviceId),
    });
    if (!decision.entitled) {
      throw decision.reason === 'DEVICE_NOT_REGISTERED'
        ? new DomainError(
            'DEVICE_NOT_REGISTERED',
            'Register this device before playing',
            HttpStatus.FORBIDDEN,
          )
        : new DomainError(
            'NOT_ENTITLED',
            'Your plan does not include this title',
            HttpStatus.FORBIDDEN,
            {
              plan: profile.plan,
            },
          );
    }

    const now = nowSeconds();
    const candidates = slotCandidates({
      plan: profile.plan,
      slots,
      deviceId: dto.deviceId,
      nowSec: now,
    });
    const session = await this.claim(userId, dto, candidates, now);
    if (!session) {
      const active = slots.filter((slot) => isSlotActive(slot, now));
      throw new DomainError(
        'CONCURRENCY_LIMIT_REACHED',
        `Your ${profile.plan} plan allows ${MAX_STREAMS[profile.plan]} stream(s) at a time`,
        HttpStatus.CONFLICT,
        {
          plan: profile.plan,
          maxStreams: MAX_STREAMS[profile.plan],
          activeStreams: active.map((slot) => ({
            titleId: slot.titleId,
            deviceId: slot.deviceId,
            deviceName:
              devices.find((device) => device.deviceId === slot.deviceId)?.name ?? 'Unknown device',
            startedAt: slot.startedAt,
          })),
        },
      );
    }
    await this.repository.touchDevice(userId, dto.deviceId);
    this.logger.log({ userId, titleId: dto.titleId, slot: session.slot }, 'Stream slot acquired');
    return this.toSessionDto(session);
  }

  async heartbeat(userId: string, sessionId: string): Promise<SessionDto> {
    const slot = await this.findSession(userId, sessionId);
    const extended =
      slot &&
      (await this.repository.extendSlot(userId, slot, this.env.SESSION_TTL_SEC, nowSeconds()));
    if (!extended) {
      throw new DomainError(
        'SESSION_EXPIRED',
        'This playback session has ended; start playback again',
        HttpStatus.GONE,
      );
    }
    return this.toSessionDto(extended);
  }

  /** Idempotent: releasing an unknown or expired session is not an error. */
  async release(userId: string, sessionId: string): Promise<void> {
    const slot = await this.findSession(userId, sessionId);
    if (slot) await this.repository.releaseSlot(userId, slot);
  }

  private async claim(
    userId: string,
    dto: AcquireSessionDto,
    candidates: { reuse?: StreamSlot; free: number[] },
    now: number,
  ): Promise<StreamSlot | undefined> {
    const ttl = this.env.SESSION_TTL_SEC;
    if (candidates.reuse) {
      try {
        return await this.repository.replaceSlot(userId, candidates.reuse, dto.titleId, ttl, now);
      } catch (error) {
        if (!(error instanceof SlotTakenError)) throw error;
      }
    }
    for (const slot of candidates.free) {
      try {
        return await this.repository.claimSlot(
          userId,
          slot,
          { titleId: dto.titleId, deviceId: dto.deviceId },
          ttl,
          now,
        );
      } catch (error) {
        // Lost a race for this slot: try the next one.
        if (!(error instanceof SlotTakenError)) throw error;
      }
    }
    return undefined;
  }

  private async findSession(userId: string, sessionId: string): Promise<StreamSlot | undefined> {
    const { slots } = await this.repository.loadUser(userId);
    return slots.find((slot) => slot.sessionId === sessionId);
  }

  private toProfileDto(profile: Profile): ProfileDto {
    return {
      userId: profile.userId,
      plan: profile.plan,
      country: profile.country,
      maxStreams: MAX_STREAMS[profile.plan],
      maxDevices: MAX_DEVICES,
      deviceCount: profile.deviceCount,
    };
  }

  private toSessionDto(slot: StreamSlot): SessionDto {
    return {
      sessionId: slot.sessionId,
      titleId: slot.titleId,
      deviceId: slot.deviceId,
      startedAt: slot.startedAt,
      expiresAt: new Date(slot.ttl * 1000).toISOString(),
      heartbeatIntervalSec: this.env.HEARTBEAT_INTERVAL_SEC,
    };
  }
}
