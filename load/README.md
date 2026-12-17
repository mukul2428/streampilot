# Load tests

[k6](https://k6.io) scripts for the BFF. They run in the `grafana/k6` Docker image, so nothing needs
installing.

```bash
pnpm infra:up                      # Keycloak, Redis, Postgres, LocalStack...
# start catalog and entitlement, then the BFF without its per-user rate limit (ADR 0012):
# every virtual user is the same demo viewer.
#   cd services/bff && RATE_LIMIT_USER_PER_SEC=0 node --env-file-if-exists=.env dist/main.js
./load/run.sh home                 # 50 virtual users, 60 s at full load
VUS=10 DURATION=120s ./load/run.sh home
```

`run.sh` gets the demo viewer's token from Keycloak on the host, then runs the script. The
container reaches the BFF at `http://host.docker.internal:4000` (set `BFF_URL` to change it). A
JSON summary is written to `load/results/`, which git ignores.

## `home.js`

This test sends the `home` query, the viewer app's landing page, as the `viewer` user on the `WEB`
device. One response has 8 rails and 152 titles, each with a poster and an entitlement check. In
the BFF this is about 600 resolved fields, 2 catalog `titles` batches and 2 entitlement batches.
There are 103 different titles, and a batch holds at most 100 ids.

Load ramps up for 10 s, holds for `DURATION`, then ramps down for 5 s. The thresholds are under
1% errors, p95 under 500 ms and over 99% passing checks.

## Results

Measured on 2026-12-17 on one laptop (Apple Silicon, 10 cores) running the whole stack. The BFF,
catalog and entitlement ran as single Node processes with `NODE_ENV=production` and tracing to
Grafana switched on. Each run held for 60 s; none had an error.

| Virtual users | Response cache | Throughput | p50    | p95    | p99    | Catalog calls per page |
| ------------- | -------------- | ---------- | ------ | ------ | ------ | ---------------------- |
| 10            | off            | 131 req/s  | 69 ms  | 94 ms  | 119 ms | 3                      |
| 10            | on             | 137 req/s  | 67 ms  | 86 ms  | 110 ms | 2                      |
| 50            | off            | 120 req/s  | 378 ms | 540 ms | 636 ms | 3                      |
| 50            | on             | 128 req/s  | 365 ms | 473 ms | 543 ms | 2                      |

"Cache off" means `CACHE_HOME_TTL_SEC=0 CACHE_TITLE_TTL_SEC=0`. Entitlement was called twice per
page in every run, because entitlement answers are per user and are never cached.

## What the numbers say

- **The BFF's CPU is the limit, not the services behind it.** Throughput stays near 130 req/s
  whether 10 or 50 users are sending. More users only queue up, so latency grows. Each page costs
  the BFF's single thread about 8 ms of CPU, mostly resolving GraphQL fields. Under load,
  entitlement answered in 6 ms at p50 and 30 ms at p95; catalog in 21 ms and 75 ms. Without the
  entitlement field, the same page served about 350 req/s.
- **The cache saves a third of catalog calls, and a little latency.** The rails come from Redis
  instead of the catalog, so each page makes 2 catalog calls instead of 3. At 50 users p95 fell
  from 540 ms to 473 ms. The gain is small because the catalog is fast and local; it would be
  larger with a real network between services.
- **Tracing costs about 13% of throughput.** Every request is traced (there is no sampler). In
  production, sample a share of requests instead.
- **The laptop is busy too.** Kafka alone uses about 1.7 cores when idle, so these are floor
  numbers, not what one BFF task gets on its own CPU.

## Changes made from these runs

- The entitlement service now reads a user's profile in the same DynamoDB query as their grants
  and devices: one call per check instead of two.

Tried and dropped, because they made no measurable difference: turning off Apollo's cache-control
plugin, and sending DataLoader batches one event-loop turn later.

## Scaling the BFF

The BFF is stateless (sessions are tokens, the cache is Redis), so throughput grows with more
copies: more Fargate tasks behind the load balancer in AWS (see
[docs/aws-deployment.md](../docs/aws-deployment.md)), or Node's cluster mode on one machine.
