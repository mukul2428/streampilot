/**
 * OAuth tokens kept in the encrypted Auth.js session cookie, and their refresh.
 * Framework-free so it can be unit tested.
 */
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Kept for the Keycloak logout redirect (id_token_hint). */
  idToken?: string;
  /** Access token expiry, in epoch seconds. */
  expiresAt: number;
}

export interface TokenEndpointConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

/** Read the token fields out of an Auth.js JWT (a loosely typed record). */
export function tokensFrom(record: Record<string, unknown>): OAuthTokens | null {
  const { accessToken, refreshToken, idToken, expiresAt } = record;
  if (typeof accessToken !== 'string' || typeof expiresAt !== 'number') return null;
  return {
    accessToken,
    expiresAt,
    ...(typeof refreshToken === 'string' ? { refreshToken } : {}),
    ...(typeof idToken === 'string' ? { idToken } : {}),
  };
}

/** Refresh a little early, so a token never expires on its way to the BFF. */
export function needsRefresh(tokens: OAuthTokens, nowSec: number, earlySec = 30): boolean {
  return nowSec >= tokens.expiresAt - earlySec;
}

/**
 * Trade the refresh token for a new access token at the issuer's token endpoint.
 * Keycloak may rotate the refresh token; keep the old one if it does not.
 * Throws when the refresh token is expired or revoked: the user must sign in again.
 */
export async function refreshTokens(
  tokens: OAuthTokens,
  config: TokenEndpointConfig,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<OAuthTokens> {
  if (!tokens.refreshToken) throw new Error('No refresh token');
  const doFetch = config.fetch ?? fetch;
  const response = await doFetch(`${config.issuer}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: tokens.refreshToken,
    }),
    signal: AbortSignal.timeout(5000),
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok || typeof body.access_token !== 'string') {
    const reason = typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`;
    throw new Error(`Token refresh failed: ${reason}`);
  }
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 300;
  return {
    accessToken: body.access_token,
    expiresAt: nowSec + expiresIn,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : tokens.refreshToken,
    ...(typeof body.id_token === 'string'
      ? { idToken: body.id_token }
      : tokens.idToken
        ? { idToken: tokens.idToken }
        : {}),
  };
}

/** Keycloak's end-session URL: signs the user out of Keycloak too, not only this app. */
export function keycloakLogoutUrl(
  issuer: string,
  postLogoutRedirect: string,
  idToken?: string,
): string {
  const url = new URL(`${issuer}/protocol/openid-connect/logout`);
  url.searchParams.set('post_logout_redirect_uri', postLogoutRedirect);
  if (idToken) url.searchParams.set('id_token_hint', idToken);
  return url.toString();
}
