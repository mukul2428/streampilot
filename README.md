# StreamPilot

An OTT (Netflix-style) streaming platform: a Node.js/TypeScript GraphQL BFF and microservices on AWS,
plus a Python LangGraph multi-agent content-ops copilot on Amazon Bedrock that enriches, moderates
and searches content, with Camunda BPMN approval workflows and event-driven AWS services.

> **Status: Phase 0 (foundation) done.** The monorepo, shared libraries, event contracts, local
> infrastructure and CI are in place. Services and apps arrive from Phase 1 on. See [Roadmap](#roadmap).

## Prerequisites

| Tool        | Version                               | Install (macOS)                                    |
| ----------- | ------------------------------------- | -------------------------------------------------- |
| Node.js     | 20.11+ (24 recommended, see `.nvmrc`) | `brew install node`                                |
| pnpm        | 12                                    | `brew install pnpm`                                |
| Docker      | Desktop or Engine with Compose v2     | docker.com                                         |
| uv (Python) | 0.13+                                 | `brew install uv` (installs Python 3.12 on demand) |

## Quick start

```bash
pnpm install                 # Node dependencies + git hooks
pnpm infra:up                # Postgres+pgvector, Redis, LocalStack, Keycloak, Kafka; waits until healthy
pnpm build && pnpm test      # build and test every package

cd services/ai && uv sync && uv run pytest   # Python service
```

Stop with `pnpm infra:down`; wipe all data with `pnpm infra:reset`.

### Local infrastructure

| Service                | Address                 | Notes                                                                                                                                              |
| ---------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres 16 + pgvector | `localhost:5432`        | databases `catalog` (role `catalog_svc`) and `ai` (role `ai_svc`, schemas `ai`, `vectors`)                                                         |
| Redis 7                | `localhost:6379`        | cache, rate limits, semantic cache                                                                                                                 |
| LocalStack             | `http://localhost:4566` | buckets, queues + DLQs, topics, event bus + rules, DynamoDB table, Kinesis stream: see [bootstrap](docker/localstack/init/ready.d/01-bootstrap.sh) |
| Keycloak               | `http://localhost:8080` | realm `streampilot`, users `viewer`/`editor`/`admin`: see [docker/keycloak](docker/keycloak/README.md)                                             |
| Kafka (KRaft)          | `localhost:9092`        | topics `playback.events`, `playback.events.dlq`                                                                                                    |

LocalStack runs image 4.14, the last one that needs no auth token. To use a current release,
see [ADR 0002](docs/adr/0002-localstack-image.md) and `docker/.env.example`.

## Repository layout

```
apps/            web (viewer), ops (dashboard)                      Phase 1, 3, 4
services/        bff, catalog, entitlement, playback, workflow,     Phase 1–4
                 mcp-server (TypeScript), ai (Python, FastAPI)      config + tests in place
lambdas/         on-upload, event-router                            Phase 4
packages/
  config/        tsconfig, ESLint, Prettier, Jest presets; zod env loader
  logger/        pino JSON logs with OTel trace ids and secret redaction
  resilience/    HTTP client: timeouts, retries with jittered backoff, circuit breaker
  contracts/     versioned event JSON Schemas → generated TS types + runtime validation
docker/          docker-compose, Postgres/LocalStack init, Keycloak realm
docs/adr/        Architecture Decision Records
```

Each service directory already has a `.env.example` with its port and dependencies.

## Shared packages

**`@streampilot/config`**: every service validates its env with zod at startup and fails fast;
errors name the variable but never print its value.

```ts
const env = loadEnv(baseServiceEnvSchema.extend({ DATABASE_URL: z.url() }));
```

**`@streampilot/logger`**: structured JSON (`level`, `service`, `message`, ISO `time`), plus
`trace_id`/`span_id` from the active OpenTelemetry span; `authorization`, cookies, passwords,
tokens and API keys are redacted.

**`@streampilot/resilience`**: the client for every service-to-service call.

```ts
const catalog = createHttpClient({ name: 'catalog', baseUrl: env.CATALOG_URL, timeoutMs: 2000 });
const title = await catalog.get<Title>(`/titles/${id}`);
```

- per-attempt timeout (`TimeoutError`)
- retries only idempotent requests (GET/HEAD/PUT/DELETE, or `idempotent: true`) on timeouts,
  network errors, 408/429/502/503/504; full-jitter exponential backoff; honours `Retry-After`
- opossum circuit breaker per dependency: only 5xx/timeouts/network errors count; an open breaker
  fails fast with `CircuitOpenError` and is never retried

**`@streampilot/contracts`**: the JSON Schemas in
[`src/events/schemas`](packages/contracts/src/events/schemas) are the source of truth. `pnpm generate`
writes the TypeScript types; CI fails if they are stale.

```ts
const event = createEvent(
  'TitlePublished.v1',
  { titleId, slug, publishedAt, publishedBy },
  { source: EVENT_SOURCES.catalog },
); // validated before it is published
const incoming = parseEvent(JSON.parse(message.Body)); // consumers validate too
```

| Event                         | Producer          | Consumers (LocalStack routing)                      |
| ----------------------------- | ----------------- | --------------------------------------------------- |
| `TitleUploaded.v1`            | lambda on-upload  | workflow-events queue                               |
| `TitleEnrichmentRequested.v1` | workflow          | ai-jobs queue                                       |
| `TitleModerationRequested.v1` | workflow          | ai-jobs queue                                       |
| `TitleEnriched.v1`            | ai                | workflow-events, catalog-events                     |
| `TitleModerated.v1`           | ai                | workflow-events                                     |
| `TitlePublished.v1`           | catalog           | bff-events, ai-jobs (re-embed), notifications topic |
| `PlaybackError.v1`            | playback consumer | alerts topic                                        |

`TitleModerationRequested.v1` is not in spec section 7.3. It was added because the `ai-jobs`
queue carries moderation jobs and needs an event that requests one. Every queue has a DLQ
(max 5 receives), and consumers dedupe on the envelope `id`.

## Scripts

| Command                                                       | Does                                   |
| ------------------------------------------------------------- | -------------------------------------- |
| `pnpm build` / `lint` / `typecheck` / `test`                  | Turborepo across all packages, cached  |
| `pnpm format` / `format:check`                                | Prettier                               |
| `pnpm generate` / `check:generated`                           | Regenerate event types / fail if stale |
| `pnpm infra:up` / `infra:down` / `infra:reset` / `infra:logs` | Local infrastructure                   |

Commits follow [Conventional Commits](https://www.conventionalcommits.org) (enforced by commitlint);
staged files are formatted by lint-staged on commit.

## Roadmap

| Phase | Scope                                                                   | Status  |
| ----- | ----------------------------------------------------------------------- | ------- |
| 0     | Monorepo, shared packages, contracts, local infra, CI                   | ✅ done |
| 1     | Catalog, entitlement, playback services; BFF; Keycloak auth; viewer app | next    |
| 2     | AI service: embeddings, pgvector hybrid search, semantic search         |         |
| 3     | LangGraph agents, RAG copilot, guardrails, MCP server                   |         |
| 4     | Camunda workflow, event-driven ingestion, telemetry, ops dashboard      |         |
| 5     | OpenTelemetry end-to-end, Grafana stack, LLM evals in CI                |         |
| 6     | AWS CDK deployment, blue-green and canary                               |         |
| 7     | Resilience tests, load tests, docs polish                               |         |
| 8     | Device-specific aggregation, TV UI                                      |         |
| 9     | Optional: Helm chart, EKS                                               |         |
