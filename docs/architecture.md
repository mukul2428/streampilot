# Architecture

StreamPilot has two halves:

- **An OTT platform.** Viewers browse rails, search and watch titles on any device.
- **A GenAI content-ops copilot.** Editors upload titles; AI agents draft and moderate the
  metadata, an editor approves, and the title goes live. Editors can also ask the copilot about
  the catalog and the playback analytics.

This page shows how the pieces fit. The reasons behind each choice are in the
[ADRs](adr/README.md).

## System

```mermaid
flowchart LR
  viewer([Viewer browser]) --> web["apps/web<br/>Next.js"]
  editor([Editor browser]) --> ops["apps/ops<br/>Next.js"]
  mcpc([MCP client]) --> mcp["mcp-server<br/>TypeScript"]

  web -- "GraphQL<br/>(server side)" --> bff
  ops -- "GraphQL, SSE" --> bff

  subgraph core [Domain services]
    bff["bff<br/>NestJS + Apollo"]
    catalog["catalog<br/>NestJS"]
    entitlement["entitlement<br/>NestJS"]
    playback["playback<br/>NestJS"]
    workflow["workflow<br/>Camunda workers"]
    ai["ai<br/>Python, FastAPI, LangGraph"]
  end

  bff --> catalog & entitlement & playback & workflow & ai
  playback --> catalog & entitlement
  mcp --> catalog & ai & workflow
  ai -- tools --> catalog

  catalog --- pg[("Postgres<br/>catalog")]
  ai --- pgv[("Postgres + pgvector<br/>ai")]
  entitlement --- ddb[("DynamoDB")]
  playback --- ddb
  bff --- redis[("Redis")]
  ai --- redis
  workflow --- camunda[["Camunda 8"]]
  ai --- llm[["LLM: Ollama locally,<br/>Bedrock on AWS"]]
```

| Service       | Owns                                                   | Talks to                               |
| ------------- | ------------------------------------------------------ | -------------------------------------- |
| `web`, `ops`  | nothing; sign-in session only                          | BFF only                               |
| `bff`         | response cache, rate-limit buckets (Redis)             | every domain service                   |
| `catalog`     | titles, series, episodes, collections, daily analytics | Kafka (consumer)                       |
| `entitlement` | plans, grants, devices, stream slots (DynamoDB)        | nothing                                |
| `playback`    | sessions, progress (DynamoDB)                          | catalog, entitlement, Kafka (producer) |
| `ai`          | embeddings, conversations, AI jobs, guardrail log      | catalog (as tools), LLM, EventBridge   |
| `workflow`    | the approval process (Camunda)                         | catalog, S3, EventBridge               |
| `mcp-server`  | nothing (read-only tools)                              | catalog, ai, workflow                  |

Rules that hold everywhere:

- **Next.js holds no business logic.** The apps only call the BFF, and the web app keeps OAuth
  tokens on its server ([ADR 0006](adr/0006-web-tokens-stay-on-the-server.md)).
- **Each service owns its data.** No service reads another's tables. They talk over REST
  (OpenAPI at `/docs`) and versioned events (`packages/contracts`).
- **The AI service reaches the catalog only through its tools**, never its database.
- **Every network call has a timeout, retries with jittered backoff and a circuit breaker**
  (`@streampilot/resilience` in Node, tenacity in Python).
- **Configuration is environment variables**, validated at startup (zod, pydantic-settings).

## A home page request

The BFF turns one GraphQL query into a few batched REST calls.

```mermaid
sequenceDiagram
  autonumber
  participant W as web server
  participant B as BFF
  participant R as Redis
  participant C as catalog
  participant E as entitlement
  W->>B: query home(device: WEB) + access token
  B->>B: verify JWT (cached JWKS), depth and cost limits
  B->>R: take a token from the user's bucket
  B->>R: GET cached rails for WEB
  alt cache miss
    B->>C: GET /collections?device=WEB
    B->>R: SET rails (60 s)
  end
  Note over B: DataLoader collects the titles of all rails
  B->>C: GET /titles?ids=… (≤ 100 ids per call)
  B->>E: POST /check (same ids, internal token)
  B-->>W: rails, posters sized for the device, entitled / locked
```

- The BFF signs a 60-second internal token for each call, so services know the user without
  seeing the user's access token ([ADR 0004](adr/0004-graphql-bff.md)).
- The client names its device class once (`x-device-type`). The BFF's device profile then sets
  artwork sizes, how many rails and items, and the synopsis length: a set-top box gets under a
  quarter of the web's payload ([ADR 0017](adr/0017-device-profiles-in-the-bff.md)).
- Entitlement answers are per user and never cached. If the entitlement service is down, the
  page still renders with every title locked as `UNAVAILABLE`
  ([ADR 0013](adr/0013-graceful-degradation.md)).
- Load test results for this query are in [load/README.md](../load/README.md).

## Content ingestion and approval

Uploads are event-driven. Camunda runs the long-lived process; each step is a small,
retryable job.

```mermaid
sequenceDiagram
  autonumber
  actor Ed as Editor (ops)
  participant S3
  participant L as on-upload Lambda
  participant EB as EventBridge
  participant WF as workflow + Camunda
  participant AI as ai (SQS jobs)
  participant CAT as catalog
  participant BFF
  Ed->>WF: request an upload ticket (via BFF)
  WF->>CAT: create a draft title
  WF-->>Ed: pre-signed S3 URL
  Ed->>S3: PUT the video
  S3->>L: object created
  L->>EB: TitleUploaded
  EB->>WF: (SQS) start the process
  WF->>EB: TitleEnrichmentRequested
  EB->>AI: (SQS) draft synopsis, genres, moods, tags, rating
  AI->>EB: TitleEnriched
  EB->>WF: (SQS) correlate by job id
  WF->>EB: TitleModerationRequested
  EB->>AI: (SQS) moderate the draft
  AI->>EB: TitleModerated
  EB->>WF: (SQS) correlate
  WF-->>Ed: user task in the review queue
  Ed->>WF: approve (with edits)
  WF->>CAT: apply metadata, publish
  WF->>EB: TitlePublished
  EB->>AI: re-embed the title
  EB->>BFF: (SQS) drop cached pages
```

The process itself (`services/workflow`):

```mermaid
stateDiagram-v2
  [*] --> Enriching: TitleUploaded
  Enriching --> Moderating: TitleEnriched
  Enriching --> Enriching: no answer in time (ask again)
  Moderating --> Rejected: BLOCKED (rules only)
  Moderating --> InReview: OK or NEEDS_ATTENTION
  Moderating --> Moderating: no answer in time (ask again)
  InReview --> Published: APPROVE
  InReview --> Enriching: REQUEST_CHANGES (at most 2)
  InReview --> Rejected: REJECT
  InReview --> InReview: overdue, admins notified (review stays open)
  Published --> [*]
  Rejected --> [*]
```

Why Camunda and how events are correlated:
[ADR 0009](adr/0009-content-approval-workflow-and-telemetry.md).

## The copilot

A LangGraph graph in the AI service. Answers stream to the ops console over Server-Sent Events
(ops → BFF → ai).

```mermaid
flowchart LR
  start((question)) --> gi[guard input<br/>injection rules,<br/>classifier, PII]
  gi -- blocked --> done((end))
  gi --> sup[supervisor<br/>picks an agent]
  sup --> agent[agent<br/>search, analytics,<br/>metadata or moderation]
  agent -- tool call --> tools[tools<br/>allow-listed per agent,<br/>max 6 calls]
  tools --> agent
  tools -. write .-> confirm{{user confirms}}
  agent --> go[guard output<br/>PII, unsafe content,<br/>schema]
  go --> done
```

- Each agent may call only its own tools. Writes pause for the editor's confirmation, and the
  thread is checkpointed in Postgres.
- Answers cite their sources. Repeated questions come from a Redis semantic cache.
- The same tools are exposed to MCP clients by `mcp-server`, read-only
  ([ADR 0008](adr/0008-agents-copilot-and-mcp.md)).
- Guardrails and their limits: [responsible-ai.md](responsible-ai.md).

## Playback telemetry

```mermaid
flowchart LR
  player([HLS player]) -- start, heartbeat,<br/>events --> playback
  playback -- slot claim --> entitlement
  playback -- PlaybackEvent --> stream[["Kafka locally,<br/>Kinesis on AWS"]]
  stream --> consumer[catalog consumer]
  consumer --> stats[("daily stats<br/>Postgres")]
  stream -. bad records .-> dlq[["dead-letter topic"]]
  consumer -. error spike .-> alert[[PlaybackError<br/>EventBridge, SNS]]
  stats --> analytics[ops analytics]
  stats --> tools[copilot analytics tools]
```

Kafka and Kinesis are swapped by configuration only. Each event is counted once: the consumer
records its id in the same transaction. When a title's error rate spikes, the consumer puts
`PlaybackError` on EventBridge, which alerts through SNS (at most once per title a day).

## Cross-cutting

| Concern       | How                                                                                                                       | More                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Auth          | OIDC (Keycloak locally, Cognito on AWS); roles from groups; the BFF checks every token; internal tokens between services  | [ADR 0004](adr/0004-graphql-bff.md), [ADR 0006](adr/0006-web-tokens-stay-on-the-server.md) |
| Limits        | GraphQL depth and cost limits; per-user token bucket in the BFF; per-IP WAF rule at the edge                              | [ADR 0012](adr/0012-rate-limiting-per-user-and-per-ip.md)                                  |
| Resilience    | Timeouts, retries, circuit breakers; fallbacks per dependency; fault-injection tests                                      | [ADR 0013](adr/0013-graceful-degradation.md)                                               |
| Observability | OpenTelemetry traces, metrics and logs from every service, through queues and down to model calls; Grafana (LGTM) locally | [ADR 0010](adr/0010-observability-stack-and-evals.md)                                      |
| AI quality    | Evals in CI (search relevance, moderation rules) and on Ollama (copilot, LLM judge)                                       | [evals/](../evals/README.md)                                                               |
| Operations    | Alarms, dashboards and what to do when they fire                                                                          | [runbook.md](runbook.md)                                                                   |

## On AWS

The whole platform is described in CDK (`infra/`), tested and synthesized in CI.

```mermaid
flowchart TB
  users([Browsers]) --> waf[WAF: per-IP rate limit]
  waf --> palb[public ALB<br/>HTTPS]
  apic([API clients]) --> apigw[API Gateway HTTP API<br/>throttled]
  palb --> webops[web, ops<br/>Fargate]
  webops --> ialb[internal ALB]
  apigw -- VPC link --> ialb
  ialb --> bff[BFF<br/>blue/green]
  ialb --> mcp[MCP server]
  bff --> svc[catalog, entitlement, playback,<br/>workflow, ai<br/>Fargate Spot, Service Connect]
  svc --- rds[(RDS Postgres<br/>+ pgvector)]
  svc --- ddb[(DynamoDB)]
  svc --- valkey[(ElastiCache Valkey)]
  svc --- bus[[EventBridge, SQS, SNS,<br/>Kinesis]]
  svc --- bedrock[[Bedrock + guardrail]]
  s3[(S3 uploads)] --> lambda[on-upload Lambda<br/>canary] --> bus
```

- Every service runs on ECS Fargate on ARM64. Camunda runs as one task with its data on EFS.
- The BFF ships blue/green with a smoke test and rolls back on alarms; the Lambda ships as a
  10% canary.
- Setup, cost (about $220 a month) and teardown: [aws-deployment.md](aws-deployment.md). Why:
  [ADR 0011](adr/0011-aws-deployment-with-cdk.md).

## On Kubernetes

The same images also run from one Helm chart (`deploy/helm/streampilot`): on a local kind
cluster next to docker compose, or on the optional EKS cluster.

```mermaid
flowchart TB
  browser([Browser]) -- "localhost:3000, 3001" --> np[NodePorts<br/>web, ops, bff, mcp-server]
  subgraph kind[kind cluster, namespace streampilot]
    np --> pods[web, ops, bff, mcp-server<br/>public]
    pods --> internal[catalog, entitlement, playback,<br/>workflow, ai<br/>NetworkPolicy: namespace only]
    job[migrate Job<br/>Helm hook]
  end
  internal -- host.docker.internal --> compose[(docker compose:<br/>Postgres, Redis, LocalStack,<br/>Keycloak, Camunda, LGTM)]
  pods -- host.docker.internal --> compose
  job -. migrations .-> compose
```

- On kind, pods reach the compose services through the host. Tokens keep the public issuer
  `localhost:8080`, while pods read discovery from `host.docker.internal`.
- On EKS, values.yaml points the same chart at RDS, Valkey, SQS, Kinesis and Bedrock. Each
  service's ServiceAccount maps to its own IAM role (Pod Identity).
- Why: [ADR 0018](adr/0018-kubernetes-with-helm-alongside-ecs.md).
