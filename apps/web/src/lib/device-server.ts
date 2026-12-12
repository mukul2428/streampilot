import { createHash } from 'node:crypto';
import { cookies } from 'next/headers';
import { DEVICE_COOKIE, isDeviceId } from './device';

/**
 * The device id sent to the API: derived from the browser's id and the user's id.
 * A device belongs to one user in the entitlement service, so two people signing in
 * on the same browser must look like two devices; for one user it never changes.
 */
export function deviceIdFor(browserId: string, userId: string): string {
  const digest = createHash('sha256').update(`${browserId}:${userId}`).digest('hex');
  return `web-${digest.slice(0, 24)}`;
}

/** This browser's device id for the user, or null before the proxy has set the cookie. */
export async function currentDeviceId(userId: string): Promise<string | null> {
  const browserId = (await cookies()).get(DEVICE_COOKIE)?.value;
  return isDeviceId(browserId) ? deviceIdFor(browserId, userId) : null;
}
