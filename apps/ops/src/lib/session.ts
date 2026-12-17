import { getToken } from 'next-auth/jwt';
import { cookies } from 'next/headers';
import { cache } from 'react';
import { serverEnv } from './env';
import { jwtClaims, rolesFrom, type Role } from './roles';
import { needsRefresh, refreshTokens, tokensFrom } from './tokens';

export interface SessionInfo {
  userId: string;
  username: string;
  roles: Role[];
  accessToken: string;
  idToken?: string;
}

/**
 * The signed-in user's id and access token, for server code only (server components,
 * route handlers, server actions). Cached per request. Null when signed out.
 */
export const getSessionInfo = cache(async (): Promise<SessionInfo | null> => {
  // Cookies first: reading them marks the page as dynamic, so Next never prerenders a
  // session-dependent page at build time (when the server env is not set).
  const cookieStore = await cookies();
  const env = serverEnv();
  const token = await getToken({
    req: { headers: { cookie: cookieStore.toString() } },
    secret: env.AUTH_SECRET,
    secureCookie: env.AUTH_URL.startsWith('https://'),
  });
  const tokens = token ? tokensFrom(token) : null;
  if (!token || !tokens || typeof token.sub !== 'string') return null;

  let { accessToken } = tokens;
  // The proxy refreshes tokens before the page renders; this covers a request that
  // raced the expiry. The new token is used for this request only.
  if (needsRefresh(tokens, Math.floor(Date.now() / 1000), 0)) {
    try {
      accessToken = (
        await refreshTokens(tokens, {
          issuer: env.AUTH_KEYCLOAK_ISSUER,
          discoveryUrl: env.AUTH_KEYCLOAK_DISCOVERY_URL,
          clientId: env.AUTH_KEYCLOAK_ID,
          clientSecret: env.AUTH_KEYCLOAK_SECRET,
        })
      ).accessToken;
    } catch {
      return null;
    }
  }
  const claims = jwtClaims(accessToken);
  return {
    userId: token.sub,
    username: typeof claims.preferred_username === 'string' ? claims.preferred_username : token.sub,
    roles: rolesFrom(claims),
    accessToken,
    ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
  };
});
