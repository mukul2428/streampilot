/** Roles come from the identity provider's groups (Keycloak `groups`, Cognito `cognito:groups`). */
export const ROLES = ['viewer', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** The authenticated user, as every service sees it. */
export interface Principal {
  /** The identity provider's subject (`sub`): a stable user id. */
  userId: string;
  username: string;
  email?: string;
  name?: string;
  roles: Role[];
}

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/**
 * Turn a groups claim into roles. Keycloak may send full group paths ("/editor"),
 * so leading slashes are dropped; unknown groups are ignored.
 */
export function rolesFromGroups(groups: unknown): Role[] {
  if (!Array.isArray(groups)) {
    return [];
  }
  const roles = new Set<Role>();
  for (const group of groups) {
    if (typeof group !== 'string') continue;
    const name = group.replace(/^\/+/, '').toLowerCase();
    if (isRole(name)) roles.add(name);
  }
  return [...roles];
}

export function hasRole(principal: Principal, ...roles: Role[]): boolean {
  return roles.some((role) => principal.roles.includes(role));
}

/** A user may act on their own data; admins may act on anyone's. */
export function canActFor(principal: Principal, userId: string): boolean {
  return principal.userId === userId || hasRole(principal, 'admin');
}
