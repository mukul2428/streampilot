# Architecture Decision Records

| #                                                            | Decision                                                      | Status   |
| ------------------------------------------------------------ | ------------------------------------------------------------- | -------- |
| [0001](0001-monorepo-and-tooling.md)                         | Monorepo with Turborepo + pnpm, TypeScript 6, uv for Python   | accepted |
| [0002](0002-localstack-image.md)                             | Which LocalStack image to run locally                         | accepted |
| [0003](0003-nestjs-commonjs-and-jest.md)                     | NestJS services compiled to CommonJS, tested with Jest        | accepted |
| [0004](0004-graphql-bff.md)                                  | A GraphQL BFF in front of REST domain services                | accepted |
| [0005](0005-entitlement-stream-slots.md)                     | Stream and device limits with DynamoDB conditional writes     | accepted |
| [0006](0006-web-tokens-stay-on-the-server.md)                | The web app keeps OAuth tokens on the server                  | accepted |
| [0007](0007-local-embeddings-and-ai-provider-abstraction.md) | Local embeddings by default, behind a provider abstraction    | accepted |
| [0008](0008-agents-copilot-and-mcp.md)                       | Agents, copilot and MCP: local LLM, LangGraph, transports     | accepted |
| [0009](0009-content-approval-workflow-and-telemetry.md)      | Content approval on Camunda 8, ingestion and telemetry        | accepted |
| [0010](0010-observability-stack-and-evals.md)                | Observability on OpenTelemetry + LGTM; evals with own metrics | accepted |
| [0011](0011-aws-deployment-with-cdk.md)                      | AWS on CDK and ECS Fargate; synthesized, deployed by hand     | accepted |
| [0012](0012-rate-limiting-per-user-and-per-ip.md)            | Rate limits per user in the BFF, per IP at the edge (WAF)     | accepted |
| [0013](0013-graceful-degradation.md)                         | What the BFF does when a dependency fails                     | accepted |
| [0014](0014-pgvector-over-opensearch.md)                     | Vectors in Postgres with pgvector, not OpenSearch             | accepted |
| [0015](0015-camunda-over-step-functions.md)                  | The approval process on Camunda 8, not AWS Step Functions     | accepted |
| [0016](0016-python-for-the-ai-service.md)                    | Python for the AI service, TypeScript everywhere else         | accepted |
| [0017](0017-device-profiles-in-the-bff.md)                   | Device profiles in the BFF, named once per request            | accepted |
| [0018](0018-kubernetes-with-helm-alongside-ecs.md)           | Kubernetes with one Helm chart, next to ECS                   | accepted |
