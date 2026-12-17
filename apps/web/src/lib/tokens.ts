/**
 * OAuth tokens kept in the encrypted Auth.js session cookie, and their refresh.
 * Framework-free so it can be unit tested.
 */
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Kept for the logout redirect (id_token_hint). */
  idToken?: string;
  /** Access token expiry, in epoch seconds. */
  expiresAt: number;
}

export interface TokenEndpointConfig {
  issuer: string;
  /** The discovery document's URL when the issuer's public URL is unreachable from here. */
  discoveryUrl?: string | undefined;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

interface OidcEndpoints {
  tokenEndpoint: string;
  /** Keycloak publishes one; Cognito does not (it has its own /logout). */
  endSessionEndpoint?: string;
}

const discovered = new Map<string, Promise<OidcEndpoints>>();

/**
 * The issuer's token and end-session endpoints, from its OIDC discovery document, so
 * Keycloak (local) and Cognito (AWS) both work from the issuer URL alone. In Kubernetes
 * the issuer's public URL may be unreachable from the server: `discoveryUrl` then names an
 * internal one. Cached per URL; a failed lookup is retried on the next call.
 */
export function oidcEndpoints(
  issuer: string,
  doFetch: typeof fetch = fetch,
  discoveryUrl = `${issuer}/.well-known/openid-configuration`,
): Promise<OidcEndpoints> {
  let endpoints = discovered.get(discoveryUrl);
  if (!endpoints) {
    endpoints = (async () => {
      const response = await doFetch(discoveryUrl, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${String(response.status)}`);
      const doc = (await response.json()) as Record<string, unknown>;
      if (typeof doc.token_endpoint !== 'string') throw new Error('Issuer has no token_endpoint');
      return {
        tokenEndpoint: doc.token_endpoint,
        ...(typeof doc.end_session_endpoint === 'string'
          ? { endSessionEndpoint: doc.end_session_endpoint }
          : {}),
      };
    })();
    discovered.set(discoveryUrl, endpoints);
    endpoints.catch(() => discovered.delete(discoveryUrl));
  }
  return endpoints;
}

/**
 * A fetch for Auth.js that reads the OIDC discovery document from `discoveryUrl` instead of
 * from the issuer's own URL. Auth.js always looks up `<issuer>/.well-known/...`; in Kubernetes
 * the public issuer (http://localhost:8080 on kind) is not reachable from the pod. Every other
 * request (token, userinfo) goes to the endpoints the document names, unchanged.
 */
export function discoveryFetch(discoveryUrl: string, doFetch: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const isDiscovery = new URL(url).pathname.endsWith('/.well-known/openid-configuration');
    return isDiscovery ? doFetch(discoveryUrl, init) : doFetch(input, init);
  };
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
 * The issuer may rotate the refresh token (Keycloak does); keep the old one if it does not.
 * Throws when the refresh token is expired or revoked: the user must sign in again.
 */
export async function refreshTokens(
  tokens: OAuthTokens,
  config: TokenEndpointConfig,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<OAuthTokens> {
  if (!tokens.refreshToken) throw new Error('No refresh token');
  const doFetch = config.fetch ?? fetch;
  const { tokenEndpoint } = await oidcEndpoints(config.issuer, doFetch, config.discoveryUrl);
  const response = await doFetch(tokenEndpoint, {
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

/**
 * Where to send the browser to sign out at the identity provider too, not only in this
 * app: the OIDC end-session endpoint (Keycloak), or Cognito's /logout, which lives on the
 * same hosted domain as its token endpoint. Either way the user comes back to
 * `postLogoutRedirect`, which must be registered with the client.
 */
export async function logoutUrl(
  config: Omit<TokenEndpointConfig, 'clientSecret'>,
  postLogoutRedirect: string,
  idToken?: string,
): Promise<string> {
  const endpoints = await oidcEndpoints(config.issuer, config.fetch ?? fetch, config.discoveryUrl);
  if (endpoints.endSessionEndpoint) {
    const url = new URL(endpoints.endSessionEndpoint);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('post_logout_redirect_uri', postLogoutRedirect);
    if (idToken) url.searchParams.set('id_token_hint', idToken);
    return url.toString();
  }
  const url = new URL('/logout', endpoints.tokenEndpoint);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('logout_uri', postLogoutRedirect);
  return url.toString();
}
