# ADR 0013: What the BFF does when a dependency fails

- Status: accepted
- Date: 2026-12-17

## Context

The home page needs the catalog, the entitlement service and Redis; search also needs the AI
service. Phase 7 asks for verified timeouts and circuit breakers and for graceful degradation
(spec, Phase 7). For each dependency we had to choose: fail the request, or serve less.

Every downstream call goes through `@streampilot/resilience`: a timeout, retries with jittered
backoff on transient errors (GET, HEAD, PUT and DELETE only, unless a call says it is safe to
repeat), and a circuit breaker. The breaker opens
at 50% failures once 10 calls were made in 10 s, then lets one trial call through after 10 s.

| Client               | Timeout | Retries | Why                                                  |
| -------------------- | ------- | ------- | ---------------------------------------------------- |
| catalog, entitlement | 2 s     | 2       | fast services; a retry usually lands on a new task   |
| playback             | 2 s     | 2       | heartbeats are retried; starting playback is not     |
| AI search            | 5 s     | 1       | may call a small model; keyword search is the plan B |
| AI agents (copilot)  | 180 s   | 0       | long LLM runs; never repeat one                      |
| workflow             | 5 s     | 1       | Camunda calls                                        |

## Decision

| Dependency down     | What the user gets                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| AI service          | Semantic search falls back to keyword search; the result says so in `why`. Similar titles are empty. The copilot shows an error.           |
| Entitlement service | The home and title pages still render. Every title is locked with reason `UNAVAILABLE` ("can't check your plan right now"), not "upgrade". |
| Redis               | Pages are served without the cache; rate limits are not enforced.                                                                          |
| Catalog             | The request fails: there is nothing to show without it.                                                                                    |
| Playback            | Starting playback fails with an error the player shows.                                                                                    |

Entitlement **fails closed**: an unknown answer is shown as locked, never as entitled. The
page is still useful (browse, search, details), and nothing is given away, because the
playback service checks entitlement again before it hands out a stream. Showing the reason
`UNAVAILABLE` keeps the UI from asking a paying user to upgrade. Errors that are not dependency
failures (a 4xx, a bug) still fail the request, so they are not hidden.

## Consequences

- `services/bff/test/resilience.e2e.test.ts` injects each fault (hangs, connection resets, a
  service that is down, slow answers, a 503, a paused Redis) and checks these outcomes and
  their timing, including the AI breaker opening and closing.
- Clients must handle the `UNAVAILABLE` reason; the web app does.
- The runbook (docs/runbook.md) maps each degraded mode to its signals and fixes.
