# ADR 0012: Rate limits per user in the BFF, per IP at the edge

- Status: accepted
- Date: 2026-12-17

## Context

The spec (section 11) asks for "rate limiting (Redis token bucket) per user + per IP" in the
BFF. Two facts make a per-IP limit in the BFF the wrong place:

- Browsers never call the BFF. The web and ops apps keep tokens on their servers and call the
  BFF from there (ADR 0006). The BFF therefore sees a handful of server IPs, so one per-IP
  bucket would be shared by every viewer of the web app.
- In AWS the BFF sits behind an internal ALB, reached from the apps or from API Gateway's VPC
  link (ADR 0011). The address the BFF sees is the load balancer's, unless it trusts
  `X-Forwarded-For`, which any client can fake when the BFF is reached some other way.

The GraphQL depth and complexity limits (Phase 1) already cap what one request may cost.

## Decision

**Per user, in the BFF.** A guard runs after the access-token check and takes one token from
the user's bucket in Redis:

- 20 requests a second, with bursts of 60, by default (`RATE_LIMIT_USER_PER_SEC`,
  `RATE_LIMIT_USER_BURST`). A page load or a copilot question is a few requests.
- The bucket is a small Lua script, so the read, refill and take happen atomically. It uses
  Redis's clock, so every BFF task agrees on the time.
- One GraphQL request takes one token, however many root fields it has.
- Over the limit: GraphQL answers `RATE_LIMITED` with `details.retryAfterSec`, REST answers
  429, and both send `Retry-After`. The `streampilot.rate_limit.rejections` metric counts them.
- Health checks have no user and are not limited.
- If Redis fails, requests go through (and a warning is logged at most once a minute). Like
  the response cache, the limiter protects the BFF but must not take it down.

**Per IP, at the edge.** In AWS, a WAF web ACL on the public ALB (web and ops) blocks an IP
that sends more than 600 requests in a minute, and runs AWS's known-bad-inputs rules. The WAF
sees the real client address, and blocks it before it reaches a server. It costs about $7 a
month.

The public API (API Gateway HTTP API) keeps its stage throttling (50 requests a second, bursts
of 100) plus the per-user limit. HTTP APIs cannot take a WAF; a per-IP limit there needs
CloudFront with a WAF in front. That is listed for production in ADR 0011.

Locally there is no per-IP limit: there is no edge.

## Consequences

- One user cannot starve the others, whichever app or API they use.
- Load tests run as one demo user, so they start the BFF with `RATE_LIMIT_USER_PER_SEC=0`
  (load/README.md).
- A user with several devices shares one bucket. 20 a second leaves room for that.
- The limits are deliberately generous. The rejection metric shows whether real users hit them
  before they are lowered.
