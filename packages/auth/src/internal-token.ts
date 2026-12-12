import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { AuthenticationError } from './oidc';
import { rolesFromGroups, type Principal } from './principal';

/**
 * The BFF verifies the user's access token once, then forwards the user to
 * internal services as a short-lived token it signs itself. Services trust only
 * this token (plus network isolation), so they never need the identity provider.
 */
export const INTERNAL_TOKEN_HEADER = 'x-internal-token';

const ALGORITHM = 'HS256';
const AUDIENCE = 'streampilot-internal';
const DEFAULT_ISSUER = 'streampilot-bff';
/** HS256 keys shorter than this are guessable; refuse them at startup. */
export const MIN_SECRET_LENGTH = 32;

export interface InternalTokenOptions {
  secret: string;
  /** Who signs: the BFF, or a service forwarding a call (e.g. playback → entitlement). */
  issuer?: string;
  ttlSec?: number;
}

function keyFrom(secret: string): Uint8Array {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`Internal token secret must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return new TextEncoder().encode(secret);
}

export async function signInternalToken(
  principal: Principal,
  options: InternalTokenOptions,
): Promise<string> {
  return new SignJWT({
    username: principal.username,
    groups: principal.roles,
    ...(principal.email === undefined ? {} : { email: principal.email }),
    ...(principal.name === undefined ? {} : { name: principal.name }),
  })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(principal.userId)
    .setIssuer(options.issuer ?? DEFAULT_ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${options.ttlSec ?? 60}s`)
    .sign(keyFrom(options.secret));
}

export type InternalTokenVerifier = (token: string) => Promise<Principal>;

export function createInternalTokenVerifier(secret: string): InternalTokenVerifier {
  const key = keyFrom(secret);
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, key, {
        audience: AUDIENCE,
        algorithms: [ALGORITHM],
        requiredClaims: ['exp', 'sub'],
      });
      const claims = payload as Record<string, unknown>;
      const email = typeof claims.email === 'string' ? claims.email : undefined;
      const name = typeof claims.name === 'string' ? claims.name : undefined;
      return {
        userId: payload.sub ?? '',
        username: typeof claims.username === 'string' ? claims.username : (payload.sub ?? ''),
        ...(email === undefined ? {} : { email }),
        ...(name === undefined ? {} : { name }),
        roles: rolesFromGroups(claims.groups),
      };
    } catch (error) {
      if (error instanceof joseErrors.JOSEError) {
        throw new AuthenticationError(`Invalid internal token (${error.code})`, { cause: error });
      }
      throw error;
    }
  };
}
