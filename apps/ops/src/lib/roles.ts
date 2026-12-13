/**
 * Roles from the Keycloak access token, for the UI only: to show "not allowed" instead of
 * a broken page. The BFF and the services enforce roles themselves on every request.
 */
export type Role = 'viewer' | 'editor' | 'admin';

const KNOWN: readonly Role[] = ['viewer', 'editor', 'admin'];

/** The payload of a JWT, without verifying it (the BFF verifies; this only reads). */
export function jwtClaims(token: string): Record<string, unknown> {
  const payload = token.split('.')[1];
  if (!payload) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Same rule as @streampilot/auth: Keycloak groups, without a leading '/'. */
export function rolesFrom(claims: Record<string, unknown>): Role[] {
  const groups = Array.isArray(claims.groups) ? claims.groups : [];
  const names = groups
    .filter((g): g is string => typeof g === 'string')
    .map((g) => g.replace(/^\//, '').toLowerCase());
  return KNOWN.filter((role) => names.includes(role));
}

export function canUseOps(roles: readonly Role[]): boolean {
  return roles.includes('editor') || roles.includes('admin');
}
