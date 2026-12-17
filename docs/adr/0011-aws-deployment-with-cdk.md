# ADR 0011: AWS deployment with CDK on ECS Fargate, built and synthesized but not deployed

- Status: accepted
- Date: 2026-12-14

## Context

Phase 6 takes StreamPilot to AWS (spec section 13 and Phase 6). The spec lists the stacks:
network, data, events, auth, compute, observability and pipeline. It also asks for:

- blue-green releases of the BFF through CodeDeploy;
- a 10% / 5 minute canary for the on-upload Lambda;
- GitHub OIDC for the deploy workflow;
- cost guardrails;
- Cognito replacing Keycloak, and Kinesis replacing Kafka, "via config only".

Several points needed decisions:

- Running the whole platform costs money every hour. This is a portfolio project, and the
  repository has to prove the deployment works without a bill.
- Camunda 8 on AWS is normally Camunda SaaS or a Kubernetes install with Elasticsearch.
- The BFF's blue-green release through CodeDeploy and its updates through CloudFormation
  conflict: with the CodeDeploy controller, CloudFormation cannot change the service's task
  definition.
- The spec mentions an OTel "sidecar" per task. Eleven services would mean eleven extra
  containers.
- Kinesis has no consumer groups or record headers, so the Kafka consumer does not carry over
  as it is.
- Cognito access tokens have no `aud` claim. The apps also built Keycloak-specific refresh and
  logout URLs.

## Decision

### Scope: build and synthesize; deploying is a manual workflow

- `infra/` is a complete CDK app. CI runs its tests and `cdk synth` on every change, and keeps
  the CloudFormation templates as an artifact.
- `.github/workflows/deploy.yml` deploys to a real account. It runs only by hand, from the
  protected `production` environment.
- Nothing in this repository creates AWS resources unless someone runs that workflow.
  `docs/aws-deployment.md` explains how to set an account up, what it costs and how to tear it
  down.

### Stacks

| Stack         | Contents                                                                            |
| ------------- | ----------------------------------------------------------------------------------- |
| Registry      | ECR repositories, one per image (immutable tags, scan on push, keep 10)             |
| Network       | VPC: 2 AZs, 1 NAT gateway, S3/DynamoDB gateway endpoints, the shared app SG         |
| Data          | RDS Postgres 16 + pgvector, DynamoDB tables, Valkey, S3, secrets, EFS for Camunda   |
| Events        | EventBridge bus and rules, SQS + DLQs, SNS topics, Kinesis (same as LocalStack)     |
| Auth          | Cognito user pool, viewer/editor/admin groups, web/ops/MCP clients, optional Google |
| Migrate       | One-off task: per-service roles and databases, then Prisma migrations               |
| Compute       | ECS services, public and internal ALBs, API Gateway, on-upload Lambda, guardrail    |
| Observability | CloudWatch dashboard, alarms, monthly budget                                        |
| Pipeline      | GitHub OIDC provider and the deploy role                                            |

A test parses the LocalStack bootstrap script and compares its routes and queues with the
Events stack, so local and AWS cannot drift apart.

### Compute: ECS Fargate on Graviton, not EKS

- One cluster and one service per deployable. Containers run on ARM64, which costs about 20%
  less than x86, and CI builds the images on ARM runners.
- Services call each other through ECS Service Connect (`http://catalog:4001`), the same names
  as in docker-compose.
- Backend services run on Fargate Spot (`useSpot`). The BFF, web, ops and Camunda run
  on-demand.
- EKS would add a control plane ($73/month) and a second platform to operate, for no feature
  this project needs.

### Traffic

```
browser ─► public ALB (HTTPS; app.<domain>, ops.<domain>) ─► web, ops
web, ops (server side) ─► internal ALB ─► BFF (blue/green), MCP server (/mcp)
API clients ─► API Gateway HTTP API ─► VPC link ─► internal ALB
```

- Web and ops reach the BFF through the internal ALB, not through Service Connect. That way
  the blue-green release controls all of the BFF's traffic.
- API Gateway is the public API front door: throttling, one HTTPS URL for GraphQL and MCP.

### Releases

- **BFF: ECS native blue/green, not CodeDeploy (a deviation).** ECS swaps the internal ALB's
  listener rules between two target groups. Each release follows these steps:
  1. A Lambda hook smoke-tests the new tasks on the test listener (port 8080).
  2. Production traffic moves to the new tasks, which then bake for 5 minutes.
  3. If the 5xx alarm fires during the release, ECS rolls back.

  It has the same safety as CodeDeploy, and CloudFormation drives it, so `cdk deploy` is the
  only release path.

- **on-upload Lambda: CodeDeploy canary**, as the spec says. S3 invokes the `live` alias; a new
  version gets 10% for 5 minutes and rolls back on errors.
- **Other services: rolling**, with the ECS circuit breaker. A release that never gets healthy
  rolls back by itself.
- **Migrations first.** The migrate task (`docker/migrate`) runs before the services change.
  It reruns the local Postgres init script as the RDS master user (now safe to rerun), then
  `prisma migrate deploy`.

  Migrations are forward-only. A schema change must also work with the previous release
  (expand, then contract later), so a rollback never has to undo one.

- **deploy.yml** runs these steps:
  1. Push the images, tagged with the commit SHA.
  2. Deploy the migrate stack, then run the migrate task.
  3. `cdk deploy --all`.
  4. Smoke tests: `scripts/smoke-test.sh`.
  5. If the deploy or the smoke tests fail, redeploy the previous image tag.

### Camunda: the lightweight container on Fargate, state on EFS

- The same `camunda/camunda` image and H2 settings as docker-compose (ADR 0009), run as one
  Fargate task.
- Zeebe's data and the H2 database live on EFS, through access points owned by the image's
  user.
- Settings come from `SPRING_APPLICATION_JSON`. The user's password comes from Secrets Manager;
  this was tested against the real image.
- The old task stops before the new one starts (`minHealthyPercent: 0`), because H2 and Zeebe
  hold file locks.
- **Trade-off:** there is one task and no high availability, so a restart pauses the workflow
  for about two minutes. For production, use Camunda SaaS or a Kubernetes install. Step
  Functions would mean rewriting the BPMN process.

### AI: Bedrock with a guardrail

- The AI service runs with `LLM_PROVIDER=bedrock`: Amazon Nova Pro for the large model, Nova
  Lite for the small one, and Titan Text Embeddings V2 at 1024 dimensions.
- All of these are set in `cdk.json`, along with their prices for cost tracking.
- A Bedrock Guardrail applies to every call. Hate speech and prompt attacks are filtered hard.
  The violence and sexual-content filters stay low, so that film synopses pass. Title
  moderation itself stays the AI service's job.
- The task role may invoke only the configured models and apply only that guardrail.

### Configuration-only swaps

- **Cognito for Keycloak.**
  - The BFF accepts a token whose `aud` or Cognito `client_id` is one of the allowed clients.
    It refuses ID tokens.
  - The apps find the token and logout endpoints by OIDC discovery. They use Cognito's
    `/logout` when the issuer publishes no `end_session_endpoint`.
  - The Auth.js provider keeps its `keycloak` id and `AUTH_KEYCLOAK_*` variable names. The
    provider is plain OIDC.
- **Kinesis for Kafka.**
  - With `TELEMETRY_TRANSPORT=kinesis`, playback puts records partitioned by title id. The
    traceparent travels as a JSON field, since Kinesis records have no headers.
  - The catalog reads each shard from the oldest record kept (`TRIM_HORIZON`), with no
    checkpoint store. The aggregator's dedupe table keeps ids for 8 days, longer than the
    stream's 24 hours, so records re-read after a restart, or by a second task, are not
    counted twice.
  - A record that keeps failing is logged and skipped; there is no dead-letter stream.

### Observability on AWS

- **One shared ADOT collector service** at `http://otel-collector:4318`, not a sidecar per
  task (a deviation).
- The services keep their OTLP settings from Phase 5. The collector sends traces to X-Ray and
  selected metrics (LLM cost and calls, tokens, cache hits) to CloudWatch, namespace
  `StreamPilot`.
- Container logs go to CloudWatch Logs (`/streampilot/<service>`).
- Alarms cover:
  - public 5xx;
  - BFF p95 above 1.5 s;
  - any message in a dead-letter queue;
  - LLM spend per day above `llmDailyCostAlarmUsd`.
- A monthly AWS Budget alerts at 80% of actual spend and at 100% of forecast spend.

### Demo settings, and what to change for production

These choices keep the cost down:

- single-AZ RDS and Valkey, and one NAT gateway;
- one task per service;
- `DESTROY` removal policies and no deletion protection, so `cdk destroy` leaves nothing
  billable behind.

For production, change these:

- Multi-AZ RDS with deletion protection and longer backups, and retained data;
- two NAT gateways;
- at least two tasks per service;
- WAF on the API too (the public ALB has one since ADR 0012; an HTTP API cannot take a WAF,
  so this means CloudFront in front of it);
- an ECR pull-through cache for the Docker Hub image (Camunda).

## Consequences

- The deployment is reviewable and tested without an AWS account: assertion tests on every stack, the
  drift check against LocalStack, and `cdk synth` in CI.
- A real deploy needs a domain and an ACM certificate (Cognito accepts only HTTPS callback
  URLs) and a one-time bootstrap (`docs/aws-deployment.md`).
- Running it costs about $220 a month (estimate in `docs/aws-deployment.md`). The budget alarm
  and `cdk destroy` keep a demo bounded.
- The BFF, web, ops and MCP server are only reachable through the load balancers. The other
  services are reachable only inside the VPC.
