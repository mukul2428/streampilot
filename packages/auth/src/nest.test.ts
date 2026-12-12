import 'reflect-metadata';
import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { signInternalToken, createInternalTokenVerifier } from './internal-token';
import {
  AccessTokenGuard,
  assertCanActFor,
  InternalTokenGuard,
  IS_PUBLIC_KEY,
  requestFrom,
  ROLES_KEY,
} from './nest';
import { AuthenticationError } from './oidc';
import { canActFor, hasRole, rolesFromGroups, type Principal } from './principal';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const viewer: Principal = { userId: 'u-viewer', username: 'viewer', roles: ['viewer'] };

interface FakeRequest {
  headers: Record<string, string | undefined>;
  principal?: Principal;
}

function httpContext(request: FakeRequest, metadata: Record<string, unknown> = {}) {
  const handler = () => undefined;
  for (const [key, value] of Object.entries(metadata)) {
    Reflect.defineMetadata(key, value, handler);
  }
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => Object,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('InternalTokenGuard', () => {
  const guard = new InternalTokenGuard(new Reflector(), createInternalTokenVerifier(SECRET));

  it('lets public routes through without a token', async () => {
    const request: FakeRequest = { headers: {} };
    await expect(guard.canActivate(httpContext(request, { [IS_PUBLIC_KEY]: true }))).resolves.toBe(
      true,
    );
    expect(request.principal).toBeUndefined();
  });

  it('attaches the principal from a valid token', async () => {
    const request: FakeRequest = {
      headers: { 'x-internal-token': await signInternalToken(viewer, { secret: SECRET }) },
    };
    await expect(guard.canActivate(httpContext(request))).resolves.toBe(true);
    expect(request.principal).toEqual(viewer);
  });

  it('rejects a missing or invalid token with 401', async () => {
    await expect(guard.canActivate(httpContext({ headers: {} }))).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      guard.canActivate(httpContext({ headers: { 'x-internal-token': 'not-a-jwt' } })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('enforces @Roles with 403', async () => {
    const request: FakeRequest = {
      headers: { 'x-internal-token': await signInternalToken(viewer, { secret: SECRET }) },
    };
    await expect(
      guard.canActivate(httpContext(request, { [ROLES_KEY]: ['editor', 'admin'] })),
    ).rejects.toThrow(ForbiddenException);
  });
});

describe('AccessTokenGuard', () => {
  it('reads the bearer token and maps verifier failures to 401', async () => {
    const verifier = jest.fn((token: string) =>
      token === 'good'
        ? Promise.resolve(viewer)
        : Promise.reject(new AuthenticationError('Invalid access token (ERR_JWT_EXPIRED)')),
    );
    const guard = new AccessTokenGuard(new Reflector(), verifier);

    const request: FakeRequest = { headers: { authorization: 'Bearer good' } };
    await expect(guard.canActivate(httpContext(request))).resolves.toBe(true);
    expect(request.principal).toEqual(viewer);

    await expect(
      guard.canActivate(httpContext({ headers: { authorization: 'Bearer bad' } })),
    ).rejects.toThrow('ERR_JWT_EXPIRED');
  });

  it('does not hide unexpected verifier errors', async () => {
    const guard = new AccessTokenGuard(new Reflector(), () =>
      Promise.reject(new Error('JWKS unreachable')),
    );
    await expect(
      guard.canActivate(httpContext({ headers: { authorization: 'Bearer x' } })),
    ).rejects.toThrow('JWKS unreachable');
  });
});

describe('requestFrom', () => {
  it('reads the request from a GraphQL resolver context', () => {
    const request = { headers: {} };
    const context = {
      getType: () => 'graphql',
      getArgByIndex: () => ({ req: request }),
    } as unknown as ExecutionContext;
    expect(requestFrom(context)).toBe(request);
  });

  it('explains a GraphQL context without a request', () => {
    const context = {
      getType: () => 'graphql',
      getArgByIndex: () => ({}),
    } as unknown as ExecutionContext;
    expect(() => requestFrom(context)).toThrow('GraphQL context has no request');
  });
});

describe('principal helpers', () => {
  it('maps groups to known roles only', () => {
    expect(rolesFromGroups(['/admin', 'EDITOR', 'admin', 42, 'staff'])).toEqual([
      'admin',
      'editor',
    ]);
    expect(rolesFromGroups('admin')).toEqual([]);
  });

  it('lets users act for themselves and admins act for anyone', () => {
    const admin: Principal = { userId: 'u-admin', username: 'admin', roles: ['admin'] };
    expect(hasRole(viewer, 'editor', 'viewer')).toBe(true);
    expect(canActFor(viewer, 'u-viewer')).toBe(true);
    expect(canActFor(viewer, 'u-other')).toBe(false);
    expect(canActFor(admin, 'u-other')).toBe(true);
    expect(() => {
      assertCanActFor(viewer, 'u-other');
    }).toThrow(ForbiddenException);
  });
});
