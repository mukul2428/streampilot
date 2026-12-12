/**
 * This browser's device identity. The id lives in a cookie set by the proxy on the
 * first visit, so server components can read it; the entitlement service registers
 * it on first playback (max 5 devices per user).
 */
export const DEVICE_COOKIE = 'sp_device';

/** Matches the entitlement service's device id rule: [A-Za-z0-9_-]{8,64}. */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function newDeviceId(randomUUID: () => string = () => crypto.randomUUID()): string {
  return `web-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

export function isDeviceId(value: string | undefined): value is string {
  return value !== undefined && DEVICE_ID_PATTERN.test(value);
}

const BROWSERS: [marker: string, name: string][] = [
  ['Edg/', 'Edge'],
  ['OPR/', 'Opera'],
  ['Firefox/', 'Firefox'],
  ['Chrome/', 'Chrome'],
  ['Safari/', 'Safari'],
];

const SYSTEMS: [marker: string, name: string][] = [
  ['iPhone', 'iOS'],
  ['iPad', 'iOS'],
  ['Android', 'Android'],
  ['Mac OS X', 'macOS'],
  ['Windows', 'Windows'],
  ['Linux', 'Linux'],
];

/**
 * A readable device name from the user agent, e.g. "Chrome on macOS". Order matters:
 * Edge and Opera also say "Chrome", and Chrome also says "Safari".
 */
export function deviceName(userAgent: string): string {
  const find = (table: [string, string][], fallback: string) =>
    table.find(([marker]) => userAgent.includes(marker))?.[1] ?? fallback;
  return `${find(BROWSERS, 'Browser')} on ${find(SYSTEMS, 'unknown OS')}`;
}
