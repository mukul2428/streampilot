import { decide, isGrantActive, MAX_STREAMS, slotCandidates, type StreamSlot } from './rules';

const now = new Date('2026-06-01T00:00:00Z');
const titleId = 'title-1';

describe('decide', () => {
  it('lets any paid plan watch everything', () => {
    for (const plan of ['BASIC', 'PREMIUM'] as const) {
      expect(decide({ titleId, plan, grants: [], now })).toEqual({
        titleId,
        entitled: true,
        reason: 'SUBSCRIPTION',
      });
    }
  });

  it('lets FREE watch only titles with an active grant', () => {
    expect(decide({ titleId, plan: 'FREE', grants: [], now }).reason).toBe('UPGRADE_REQUIRED');

    const grant = { titleId, grantType: 'PROMO', validFrom: '2026-01-01T00:00:00Z' };
    expect(decide({ titleId, plan: 'FREE', grants: [grant], now })).toMatchObject({
      entitled: true,
      reason: 'GRANT',
    });
    expect(decide({ titleId: 'other', plan: 'FREE', grants: [grant], now }).entitled).toBe(false);
  });

  it('lets a grant on a series cover its episodes', () => {
    const seriesGrant = {
      titleId: 'series-1',
      grantType: 'PROMO',
      validFrom: '2026-01-01T00:00:00Z',
    };
    expect(
      decide({
        titleId: 'episode-1',
        parentTitleId: 'series-1',
        plan: 'FREE',
        grants: [seriesGrant],
        now,
      }),
    ).toMatchObject({ entitled: true, reason: 'GRANT' });
  });

  it('requires a registered device only when one is asked about', () => {
    expect(
      decide({ titleId, plan: 'BASIC', grants: [], now, deviceRegistered: false }),
    ).toMatchObject({
      entitled: false,
      reason: 'DEVICE_NOT_REGISTERED',
    });
    // Not entitled at all wins over the device problem: upgrading is the real fix.
    expect(decide({ titleId, plan: 'FREE', grants: [], now, deviceRegistered: false }).reason).toBe(
      'UPGRADE_REQUIRED',
    );
  });
});

describe('isGrantActive', () => {
  it('respects validFrom and validTo', () => {
    const grant = {
      titleId,
      grantType: 'RENTAL',
      validFrom: '2026-05-01T00:00:00Z',
      validTo: '2026-06-01T00:00:00Z',
    };
    expect(isGrantActive(grant, new Date('2026-05-15T00:00:00Z'))).toBe(true);
    expect(isGrantActive(grant, new Date('2026-04-30T00:00:00Z'))).toBe(false);
    // validTo is exclusive.
    expect(isGrantActive(grant, now)).toBe(false);
  });
});

describe('slotCandidates', () => {
  const slot = (overrides: Partial<StreamSlot>): StreamSlot => ({
    slot: 0,
    sessionId: 's',
    titleId,
    deviceId: 'device-a',
    startedAt: now.toISOString(),
    ttl: 2000,
    ...overrides,
  });

  it('offers every slot of the plan when nothing is playing', () => {
    expect(slotCandidates({ plan: 'PREMIUM', slots: [], deviceId: 'd', nowSec: 1000 })).toEqual({
      free: [0, 1, 2, 3],
    });
    expect(MAX_STREAMS.FREE).toBe(1);
  });

  it('skips active slots and reuses expired ones', () => {
    const slots = [
      slot({ slot: 0, deviceId: 'tv' }),
      slot({ slot: 1, deviceId: 'phone', ttl: 500 }),
    ];
    expect(slotCandidates({ plan: 'BASIC', slots, deviceId: 'laptop', nowSec: 1000 })).toEqual({
      free: [1],
    });
  });

  it('lets a device switch titles in its own slot', () => {
    const own = slot({ slot: 1, deviceId: 'tv' });
    expect(
      slotCandidates({
        plan: 'BASIC',
        slots: [slot({ deviceId: 'phone' }), own],
        deviceId: 'tv',
        nowSec: 1000,
      }),
    ).toEqual({ reuse: own, free: [] });
  });

  it('does not reuse a slot above the limit after a downgrade', () => {
    const highSlot = slot({ slot: 3, deviceId: 'tv' });
    expect(
      slotCandidates({ plan: 'FREE', slots: [highSlot], deviceId: 'tv', nowSec: 1000 }),
    ).toEqual({
      free: [0],
    });
  });
});
