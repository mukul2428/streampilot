import {
  createParamDecorator,
  ForbiddenException,
  SetMetadata,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { type Reflector } from '@nestjs/core';
import { AuthenticationError, bearerToken, type AccessTokenVerifier } from './oidc';
import { INTERNAL_TOKEN_HEADER, type InternalTokenVerifier } from './internal-token';
import { canActFor, hasRole, type Principal, type Role } from './principal';

export const IS_PUBLIC_KEY = 'streampilot:isPublic';
export const ROLES_KEY = 'streampilot:roles';

/** Skip authentication for a route or controller (health checks, API docs). */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);

/** Require at least one of these roles. */
export const Roles = (...roles: Role[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_KEY, roles);

interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
  principal?: Principal;
}

/**
 * The underlying HTTP request for REST and GraphQL alike. Apollo puts it in the
 * resolver context (`args[2].req`); reading it here keeps this package free of
 * an @nestjs/graphql dependency.
 */
export function requestFrom(context: ExecutionContext): AuthenticatedRequest {
  if (context.getType<string>() === 'graphql') {
    const gqlContext = context.getArgByIndex<{ req: AuthenticatedRequest } | undefined>(2);
    if (!gqlContext?.req) {
      throw new Error('GraphQL context has no request; add `context: ({ req }) => ({ req })`');
    }
    return gqlContext.req;
  }
  return context.switchToHttp().getRequest<AuthenticatedRequest>();
}

function headerValue(request: AuthenticatedRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

abstract class TokenGuard implements CanActivate {
  constructor(protected readonly reflector: Reflector) {}

  protected abstract tokenFrom(request: AuthenticatedRequest): string | undefined;
  protected abstract verify(token: string): Promise<Principal>;

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) {
      return true;
    }

    const request = requestFrom(context);
    const token = this.tokenFrom(request);
    if (token === undefined) {
      throw new UnauthorizedException('Missing credentials');
    }
    try {
      request.principal = await this.verify(token);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        throw new UnauthorizedException(error.message);
      }
      throw error;
    }

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (roles !== undefined && roles.length > 0 && !hasRole(request.principal, ...roles)) {
      throw new ForbiddenException(`Requires role: ${roles.join(' or ')}`);
    }
    return true;
  }
}

/** For the BFF: authenticates users by their OIDC access token (`Authorization: Bearer`). */
export class AccessTokenGuard extends TokenGuard {
  constructor(
    reflector: Reflector,
    private readonly verifier: AccessTokenVerifier,
  ) {
    super(reflector);
  }

  protected tokenFrom(request: AuthenticatedRequest): string | undefined {
    return bearerToken(headerValue(request, 'authorization'));
  }

  protected verify(token: string): Promise<Principal> {
    return this.verifier(token);
  }
}

/** For internal services: authenticates the caller by the token the BFF signed. */
export class InternalTokenGuard extends TokenGuard {
  constructor(
    reflector: Reflector,
    private readonly verifier: InternalTokenVerifier,
  ) {
    super(reflector);
  }

  protected tokenFrom(request: AuthenticatedRequest): string | undefined {
    return headerValue(request, INTERNAL_TOKEN_HEADER);
  }

  protected verify(token: string): Promise<Principal> {
    return this.verifier(token);
  }
}

/** The authenticated user. Only valid on routes behind one of the guards above. */
export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): Principal => {
    const principal = requestFrom(context).principal;
    if (principal === undefined) {
      throw new UnauthorizedException('Not authenticated');
    }
    return principal;
  },
);

/** Throw 403 unless the principal is the user in the path, or an admin. */
export function assertCanActFor(principal: Principal, userId: string): void {
  if (!canActFor(principal, userId)) {
    throw new ForbiddenException('You can only access your own data');
  }
}

/**
 * The caller's raw internal token, for forwarding to the next service so it
 * sees the same user (e.g. playback → entitlement). Only on guarded routes.
 */
export const ForwardedInternalToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const token = headerValue(requestFrom(context), INTERNAL_TOKEN_HEADER);
    if (token === undefined) {
      throw new UnauthorizedException('Missing credentials');
    }
    return token;
  },
);
