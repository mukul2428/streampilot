# ADR 0016: Python for the AI service, TypeScript everywhere else

- Status: accepted
- Date: 2026-12-17

## Context

Everything else in StreamPilot is TypeScript: the apps, the BFF, the domain services, the MCP
server, the Lambda and the CDK app. A second language costs a second toolchain, a second set of
conventions, and contracts that must be kept in step across the boundary.

The AI service does agents (LangGraph), retrieval, local embedding models, guardrails, LLM
provider calls and evals.

## Decision

The AI service is Python 3.12 with FastAPI. Everything else stays TypeScript.

- **The ecosystem is there first.** LangGraph and its checkpointers, local embedding models
  (fastembed, ONNX), NLP tooling and most eval practice appear in Python first.
- **The boundary is narrow.** The AI service is reached over HTTP (OpenAPI) and events (the
  JSON Schemas in `packages/contracts`). Its Pydantic models mirror the schemas, and its tests
  validate what it publishes against them. The BFF and MCP server only see HTTP.
- **Same standards.** uv for dependencies, Ruff, mypy in strict mode, pytest with real
  Postgres containers, OpenTelemetry like the Node services, and its own CI job
  (ADR 0001).

## Consequences

- Two toolchains in one repository, and the event models exist twice (TypeScript generated,
  Python written by hand and tested against the schemas).
- The MCP server is TypeScript and calls the AI service over HTTP for search, so there is one
  search implementation for the copilot, the apps and MCP clients.
- The AI work can be read on its own: one service, in the language most AI code is written in.
