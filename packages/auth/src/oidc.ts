import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { rolesFromGroups, type Principal } from './principal';

/** The token is missing, malformed, expired, or was not issued for this API. */
export class AuthenticationError extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = 'AuthenticationError';
  }
}

export interface AccessTokenVerifierOptions {
  /** Expected `iss`, e.g. http://localhost:8080/realms/streampilot. */
  issuer: string;
  /**
   * Where this server fetches the issuer's discovery document, when it cannot reach the
   * issuer's public URL (e.g. a pod in Kubernetes, where `localhost` is the pod itself).
   * Defaults to `<issuer>/.well-known/openid-configuration`.
   */
  discoveryUrl?: string;
  /**
   * Who the token must be for: `aud` (Keycloak, e.g. streampilot-api) or, for Cognito
   * access tokens, which carry no `aud`, the app client in `client_id`. Several values
   * may be given, as an array or comma-separated (Cognito: one client per app).
   */
  audience: string | readonly string[];
  /**
   * Key source. Defaults to the issuer's JWKS, found through OIDC discovery and
   * cached by jose (keys are refetched when an unknown `kid` arrives).
   */
  keys?: JWTVerifyGetKey;
  /** Allowed clock skew between this server and the identity provider. */
  clockToleranceSec?: number;
  fetch?: typeof fetch;
}

export type AccessTokenVerifier = (token: string) => Promise<Principal>;

interface DiscoveryDocument {
  jwks_uri?: unknown;
}

/**
 * Resolve the JWKS lazily on first use via `/.well-known/openid-configuration`.
 * Discovery works for Keycloak and Cognito alike, so switching providers is config only.
 */
function discoveredKeys(url: string, fetchImpl: typeof fetch): JWTVerifyGetKey {
  let keys: Promise<JWTVerifyGetKey> | undefined;

  const load = async (): Promise<JWTVerifyGetKey> => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      throw new Error(`OIDC discovery failed: HTTP ${response.status} from ${url}`);
    }
    const document = (await response.json()) as DiscoveryDocument;
    if (typeof document.jwks_uri !== 'string') {
      throw new Error(`OIDC discovery document at ${url} has no jwks_uri`);
    }
    return createRemoteJWKSet(new URL(document.jwks_uri));
  };

  return async (header, token) => {
    keys ??= load().catch((error: unknown) => {
      // Do not cache a failed discovery: the identity provider may just be starting.
      keys = undefined;
      throw error;
    });
    return (await keys)(header, token);
  };
}

function audiencesOf(audience: string | readonly string[]): string[] {
  const list = typeof audience === 'string' ? audience.split(',') : audience;
  return list.map((value) => value.trim()).filter((value) => value.length > 0);
}

/**
 * Keycloak puts the API in `aud`. Cognito access tokens have no `aud` and name the app
 * client in `client_id`; Cognito ID tokens do have `aud` (the client) but are not meant
 * for APIs, so `token_use: id` is refused.
 */
function isForThisApi(payload: JWTPayload, audiences: readonly string[]): boolean {
  const claims = payload as Record<string, unknown>;
  if (claims.token_use !== undefined && claims.token_use !== 'access') return false;
  const aud = typeof payload.aud === 'string' ? [payload.aud] : (payload.aud ?? []);
  if (aud.some((value) => audiences.includes(value))) return true;
  return typeof claims.client_id === 'string' && audiences.includes(claims.client_id);
}

function toPrincipal(payload: JWTPayload): Principal {
  if (typeof payload.sub !== 'string' || payload.sub === '') {
    throw new AuthenticationError('Token has no subject');
  }
  const claims = payload as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof claims[key] === 'string' ? claims[key] : undefined;

  const email = text('email');
  const name = text('name');
  return {
    userId: payload.sub,
    // Keycloak: preferred_username; Cognito: username (access token), cognito:username (ID).
    username:
      text('preferred_username') ?? text('username') ?? text('cognito:username') ?? payload.sub,
    ...(email === undefined ? {} : { email }),
    ...(name === undefined ? {} : { name }),
    roles: rolesFromGroups(claims.groups ?? claims['cognito:groups']),
  };
}

/**
 * Build a verifier for user access tokens. It checks the signature against the
 * issuer's keys, `iss` and `exp`, that the token is for this API (`aud` or Cognito's
 * `client_id`), then maps the claims to a Principal.
 */
export function createAccessTokenVerifier(
  options: AccessTokenVerifierOptions,
): AccessTokenVerifier {
  const discoveryUrl =
    options.discoveryUrl ?? `${options.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const keys = options.keys ?? discoveredKeys(discoveryUrl, options.fetch ?? fetch);
  const audiences = audiencesOf(options.audience);

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: options.issuer,
        clockTolerance: options.clockToleranceSec ?? 30,
        requiredClaims: ['exp', 'sub'],
      });
      if (!isForThisApi(payload, audiences)) {
        throw new AuthenticationError('Invalid access token (not issued for this API)');
      }
      return toPrincipal(payload);
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      if (error instanceof joseErrors.JOSEError) {
        // jose's code (e.g. ERR_JWT_EXPIRED) is safe to surface; the token itself never is.
        throw new AuthenticationError(`Invalid access token (${error.code})`, { cause: error });
      }
      throw error;
    }
  };
}

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}
