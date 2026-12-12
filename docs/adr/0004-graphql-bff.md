# ADR 0004: A GraphQL BFF in front of REST domain services

- Status: accepted
- Date: 2026-12-12

## Context

Viewers use web, mobile, smart TVs and set-top boxes. Each needs different rails, page sizes
and artwork sizes, and every title shown needs a per-user answer to "can I watch this?".
The domain services (catalog, entitlement, playback) are REST with OpenAPI, as the spec requires.

## Decision

- **One GraphQL BFF** (NestJS, code-first, Apollo Server) aggregates the services. The
  `home(device:)` query picks rails, page size and image sizes per device class.
- **Auth.** The BFF verifies the user's OIDC access token (Keycloak; Cognito in AWS) against the
  issuer's JWKS. Downstream it sends a short-lived (60 s) HS256 internal token in
  `x-internal-token`. Services trust only that token, so a user token never reaches them, and
  they never call the identity provider.
- **Batching.** Per-request DataLoaders fetch titles and entitlement for a whole page in one
  call each (`/titles?ids=`, `/check`), so a home page costs a fixed number of service calls.
- **Caching.** Redis caches the rail layout per device and published titles by slug. It
  **fails open**: if Redis is down, requests go to the services. Entitlement and progress
  (per-user data) are never cached.
- **Query limits.** A depth limit (validation rule) and a complexity budget (estimated before
  execution) reject expensive queries before any resolver runs. List fields declare their cost
  from their page size.
- **Errors.** Services return `{ code, message, details }`. The BFF passes the code and details
  through as `extensions` (e.g. `CONCURRENCY_LIMIT_REACHED` with the active streams). Errors
  of 500 and above become `BAD_GATEWAY` with no internals. Nest's automatic HttpException
  transform is turned off, because it would replace codes with generic ones.
- **Schema.** `services/bff/schema.graphql` is generated (`pnpm generate`) and committed. CI
  fails if it is stale.

## Deviations from the spec

- **Cache key.** The spec says to cache home rails per device and plan. Rails do not depend
  on the plan, and entitlement is resolved per user anyway, so the key is the device only.
  This gives fewer cache entries and the same result.
- **Apollo Server 5** is used although it is deprecated (end of life June 10, 2027): the current
  `@nestjs/apollo` 14 supports only v5. Upgrade when `@nestjs/apollo` supports Apollo Server 6.

## Consequences

- Clients get one endpoint shaped for screens; services stay simple and independently testable.
- The BFF is on every request path, so it has timeouts, retries for idempotent calls, and
  circuit breakers per service (from `@streampilot/resilience`).
