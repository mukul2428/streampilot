/**
 * Entitlement rules as pure functions: no I/O, so every rule is unit-tested directly.
 * The repository loads the data; these decide.
 */

export const PLANS = ['FREE', 'BASIC', 'PREMIUM'] as const;
export type Plan = (typeof PLANS)[number];

export const DEVICE_TYPES = ['WEB', 'MOBILE', 'SMART_TV', 'STB'] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

/** Concurrent streams per plan (spec 6.2). */
export const MAX_STREAMS: Readonly<Record<Plan, number>> = { FREE: 1, BASIC: 2, PREMIUM: 4 };

/** Registered devices per user, whatever the plan. */
export const MAX_DEVICES = 5;

export type EntitlementReason =
  /** A paid plan includes the whole catalog. */
  | 'SUBSCRIPTION'
  /** A per-title grant (promotion, rental, purchase). */
  | 'GRANT'
  | 'UPGRADE_REQUIRED'
  | 'DEVICE_NOT_REGISTERED';

export interface TitleGrant {
  titleId: string;
  grantType: string;
  validFrom: string;
  /** ISO date; absent means no expiry. */
  validTo?: string;
}

export interface EntitlementDecision {
  titleId: string;
  entitled: boolean;
  reason: EntitlementReason;
}

export function isGrantActive(grant: TitleGrant, now: Date): boolean {
  const time = now.getTime();
  return (
    Date.parse(grant.validFrom) <= time &&
    (grant.validTo === undefined || Date.parse(grant.validTo) > time)
  );
}

/**
 * Can this user watch this title? `deviceRegistered` is checked only when the
 * caller asks about a specific device (starting playback); browsing omits it.
 */
export function decide(input: {
  titleId: string;
  /** For an episode: its series. Rights on a series cover all of its episodes. */
  parentTitleId?: string;
  plan: Plan;
  grants: readonly TitleGrant[];
  now: Date;
  deviceRegistered?: boolean;
}): EntitlementDecision {
  const { titleId } = input;
  const hasAccess =
    input.plan !== 'FREE'
      ? 'SUBSCRIPTION'
      : input.grants.some(
            (grant) =>
              (grant.titleId === titleId || grant.titleId === input.parentTitleId) &&
              isGrantActive(grant, input.now),
          )
        ? 'GRANT'
        : undefined;

  if (hasAccess === undefined) {
    return { titleId, entitled: false, reason: 'UPGRADE_REQUIRED' };
  }
  if (input.deviceRegistered === false) {
    return { titleId, entitled: false, reason: 'DEVICE_NOT_REGISTERED' };
  }
  return { titleId, entitled: true, reason: hasAccess };
}

/** A stream slot as stored: free when missing or expired. */
export interface StreamSlot {
  slot: number;
  sessionId: string;
  titleId: string;
  deviceId: string;
  startedAt: string;
  /** Epoch seconds; also DynamoDB's TTL attribute. */
  ttl: number;
}

export const isSlotActive = (slot: StreamSlot, nowSec: number): boolean => slot.ttl >= nowSec;

/**
 * Which slot should a new stream try first? A device that is already streaming
 * reuses its own slot (switching titles on one TV is not a second stream);
 * otherwise try the slots in order, free ones first.
 */
export function slotCandidates(input: {
  plan: Plan;
  slots: readonly StreamSlot[];
  deviceId: string;
  nowSec: number;
}): { reuse?: StreamSlot; free: number[] } {
  const active = input.slots.filter((slot) => isSlotActive(slot, input.nowSec));
  const reuse = active.find(
    (slot) => slot.deviceId === input.deviceId && slot.slot < MAX_STREAMS[input.plan],
  );
  if (reuse) return { reuse, free: [] };

  const taken = new Set(active.map((slot) => slot.slot));
  const free: number[] = [];
  for (let slot = 0; slot < MAX_STREAMS[input.plan]; slot += 1) {
    if (!taken.has(slot)) free.push(slot);
  }
  return { free };
}
