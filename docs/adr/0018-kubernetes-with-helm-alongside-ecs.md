# ADR 0018: Kubernetes with one Helm chart, next to ECS rather than instead of it

- Status: accepted
- Date: 2026-12-17

## Context

Phase 9 of the spec is optional: run the services on Kubernetes, locally on kind or k3d and
on EKS if wanted. ECS Fargate stays the primary deployment (ADR 0011). It is cheaper for this
size and has no cluster to keep up to date. Kubernetes is still where many teams run, and the
same services should run there without a fork.

Three questions came up:

1. **Packaging.** Raw manifests, Kustomize, or a Helm chart.
2. **What the chart holds.** Only the application services, or also Postgres, Redis, Kafka,
   Keycloak and Camunda.
3. **Sign-in on a local cluster.** Keycloak builds its issuer from the URL it is called on. A
   browser reaches it as `localhost:8080` and a pod as `host.docker.internal:8080`. The two
   would then disagree on the token's issuer, and no address works for both.

## Decision

**One Helm chart, `deploy/helm/streampilot`, for the application services only.**

- Each entry under `services:` in `values.yaml` becomes a Deployment, a Service and a
  ServiceAccount, all named after the service. Services call each other as
  `http://<name>:<port>`, as they do on ECS Service Connect. Adding a service takes a values
  entry, not a template.
- `values.yaml` describes EKS (ECR images, an ALB ingress, Bedrock, Cognito).
  `values-kind.yaml` overrides only what differs locally.
- Production details from the ECS stack carry over:
  - startup, liveness and readiness probes on the existing `/health` endpoints;
  - an HPA on the BFF;
  - non-root pods with no extra capabilities;
  - NetworkPolicies, so internal services accept traffic from their own namespace only;
  - the migrate image as a `pre-install`/`pre-upgrade` hook Job.
- Secrets are referenced, never created. On EKS a Secret would come from Secrets Manager. On
  kind, `scripts/kind-up.sh` creates it from the same development values as the
  `.env.example` files.
- Stateful infrastructure stays outside the chart. Locally it is `pnpm infra:up` (docker
  compose); on AWS it is the managed services the CDK app already creates. Data outlives a
  cluster, and running databases in Kubernetes was never a goal.

**Sign-in: one public issuer, plus an internal discovery URL.**

- Compose pins Keycloak's public hostname (`KC_HOSTNAME=http://localhost:8080`), so every
  token carries the same `iss`.
- `KC_HOSTNAME_BACKCHANNEL_DYNAMIC` keeps the token and JWKS endpoints on whatever address
  Keycloak was called on.
- Services take an optional discovery URL next to the issuer. They fetch metadata and keys
  from it, and still check tokens against the public issuer:
  - `OIDC_DISCOVERY_URL` for the BFF and the MCP server;
  - `AUTH_KEYCLOAK_DISCOVERY_URL` for web and ops.
- Without the variable, nothing changes.
- Auth.js (`@auth/core` 0.41) ignores a provider's `wellKnown` option and always fetches
  `<issuer>/.well-known/openid-configuration`. Web and ops therefore pass it a fetch
  (`customFetch`) that answers only that one request from the discovery URL. The kind run
  found this; the unit tests could not.

**Local cluster: kind, on the host ports `pnpm dev` uses.** NodePorts for web, ops, the BFF
and the MCP server are mapped to 3000, 3001, 4000 and 4005. Keycloak's redirect URIs and
CORS origins therefore stay as they are.

Telemetry runs on LocalStack's Kinesis in the cluster, as on AWS. Kafka's listeners
advertise `localhost`, which a pod cannot reach.

**EKS is optional and synth only (`-c eks=true`).**

- It uses Auto Mode, so EKS runs the nodes, the load balancer controller and storage. There
  are no node groups and no kubectl Lambda in the stack.
- Each service gets Pod Identity, an IAM role with the same grants as its ECS task role.
- The cluster's nodes may reach the shared Postgres and Valkey.
- Nothing is deployed, as with every other stack (ADR 0011).

## Consequences

- One chart, two value files: the kind run checks the same templates EKS would use.
- CI lints the chart and renders it with both value files. It checks every object against
  the Kubernetes API schemas (kubeconform), so a broken template fails the pull request.
- The kind cluster needs the compose infrastructure running and about 2 GB more memory
  for Docker.
- Images are built from the Dockerfiles ECS uses, so a cluster run also tests the images.
- Known gap on kind: presigned S3 upload URLs name `host.docker.internal:4566`, which the
  browser cannot resolve. Uploads from the ops console therefore need `pnpm dev`, or a hosts
  entry. Playback is not affected: the sample streams are public URLs.
- On EKS, Camunda and the OpenTelemetry collector are expected from their own charts, at
  `camunda:8080` and `otel-collector:4318`.
