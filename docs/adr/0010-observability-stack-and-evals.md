# ADR 0010: Observability with OpenTelemetry and one local LGTM container; evals with our own metrics

- Status: accepted
- Date: 2026-12-14

## Context

Phase 5 adds observability and AI evals (spec section 9 and Phase 5). The acceptance test is:
one trace spans web → BFF → AI → LLM, and evals run in CI with thresholds.

The spec names the pieces: OpenTelemetry in every service; Grafana, Tempo, Prometheus and
Loki locally; RED metrics, cache hit rate, queue depth, and LLM tokens and cost; `evals/` with
Ragas or DeepEval; and an `evals.yml` workflow that comments scores on PRs. Several details
needed decisions:

- Four separate backends plus a collector add five containers to a stack that already runs
  about fifteen.
- The services are Node (NestJS, Next.js) and Python (FastAPI). Their HTTP metrics differ by
  language and instrumentation version.
- Half of the hops are asynchronous: EventBridge → SQS, and Kafka.
- Ragas and DeepEval are built around an LLM judge, which defaults to a hosted model.
- An LLM eval on a local model takes minutes, too slow for every PR.

## Decision

### One `grafana/otel-lgtm` container, with our own collector config

- `docker-compose.yml` runs `grafana/otel-lgtm` (pinned): the OpenTelemetry Collector, Tempo,
  Prometheus, Loki and Grafana in one container of about 1.5 GB. It has the same components as
  separate containers, in one service to start and stop.
- We mount our own `otelcol-config.yaml`. It drops health-check spans, sets
  `deployment.environment.name`, and enables CORS for the browser. Dashboards are provisioned
  from `docker/observability/dashboards/*.json` (home: _StreamPilot · Services_).
- Grafana runs on port 3002 and OTLP on 4317/4318. On AWS (Phase 6) the services keep the
  same OTLP export, and the collector's exporters change to CloudWatch and X-Ray.

### Telemetry in the code

- **Off unless configured.** Every service starts the SDK only when
  `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Tests and CI export nothing, and a service never
  fails because the collector is down.
- **Node**: `@streampilot/logger/telemetry` wraps the NodeSDK with the http, undici,
  express, graphql, pg, ioredis, aws-sdk and pino instrumentations, and each service imports
  it first. We skip the NestJS core instrumentation because it does not support Nest 12; the
  http, express and graphql spans already name every request. The Next.js apps load the same
  SDK from `instrumentation.ts` with `webpackIgnore`, so it is not bundled: an instrumentation
  can only patch modules that Node itself loads.
- **Python**: FastAPI, httpx and psycopg instrumentations. structlog lines get `trace_id` and
  `span_id` and are also exported as OTLP log records.
- **Across queues**: the producer writes the W3C `traceparent` on the event envelope
  (EventBridge → SQS) or as a Kafka header. The consumer's span continues that trace as a
  child rather than a span link, so one trace shows the editor's click, the queue hop and the
  AI job. Fan-out is small here, so a span link's extra flexibility is not needed.
- **LLM calls** follow the OpenTelemetry GenAI conventions: a `chat <model>` span with
  `gen_ai.usage.*` tokens and our cost, plus `gen_ai.client.token.usage`,
  `gen_ai.client.operation.duration`, `streampilot.llm.cost` and `streampilot.llm.calls`.
  They are recorded from the same call record that feeds `ai.llm_call` and the optional
  Langfuse tracer, so all three agree. The span is written once the call has finished, using
  its real start and end times; the httpx span of the request to Ollama sits beside it in the
  same trace.
- **RED metrics come from Tempo's span metrics** (`traces_spanmetrics_*`). Every service,
  Node, Python or Next.js, is measured the same way. Custom metrics cover what spans cannot:
  BFF cache lookups by result (`streampilot.cache.requests`), and queue depth per SQS queue
  and its DLQ (`streampilot.queue.messages`, read with `GetQueueAttributes` by each consumer).

### Evals: our own small metrics, split between every PR and an Ollama workflow

- **Metrics** are a few lines each in `services/ai/evals/metrics.py`, with unit tests:
  recall@k and MRR for search, precision and recall for moderation, and accuracy for copilot
  routing and tool choice. For faithfulness, the spec's RAG-quality item, a small LLM judge
  grades metadata proposals against their source facts from 1 to 5, using a prompt in
  `evals/prompts/`.
- **Two tiers:**
  - `ci.yml` runs the fast suite on every PR, with no model. It runs search relevance with
    the real embedding model on a throwaway pgvector container, plus the moderation rules.
    It takes seconds and is deterministic.
  - `evals.yml` runs the model suites with Ollama and qwen3:4b-instruct as a pinned service
    container, with the model cached. It runs on PRs that touch `services/ai`, `evals/` or
    the editorial guidelines, and on demand, and comments the score table on the PR.
- Thresholds live in `evals/thresholds.yaml`, set a little below the measured baseline. A run
  below any of them fails the job.
- **Where the code lives**: the datasets, thresholds and judge prompt are in the root
  `evals/` folder, as the spec says. The runner is a package inside the AI service
  (`uv run python -m evals`) instead of `evals/run_evals.py`. It calls the real search,
  moderation and copilot code, and is linted and type-checked with it.
- **The search eval uses a hand-written catalog** of 42 titles, not the seed catalog. Seed
  synopses are generated from about ten template sentences, so relevance labels on them would
  be arbitrary.
- **The copilot eval stops the graph before the tools node** (`interrupt_before`), so it
  scores the choice of agent and tool without needing a running catalog.

## Consequences

- One container is lighter and simpler to run, but its components share one version and one
  memory limit. Moving to separate containers or managed services only changes the collector's
  exporters, not the services.
- Each consumer polls `GetQueueAttributes` once per metrics export, about every 15 s. That is
  negligible locally. On AWS, CloudWatch's own SQS metrics replace it.
- Our metrics do not include Ragas or DeepEval measures such as context precision or answer
  relevancy. The datasets are plain JSON, so either library can be added later without
  relabelling. In exchange, every number in a report can be explained line by line, and no
  hosted judge model or API key is needed.
- Scores from a 4B local model are lower and noisier than from a hosted model, so the
  model-suite thresholds are looser than the fast ones. With a different `LLM_PROVIDER` the
  same suites measure that model instead.
- The first model baseline found a real weakness: with qwen3:4b-instruct, moderation catches
  every real issue but raises false alarms on half the clean titles and escalates REVIEW
  issues to BLOCK. Auto-reject already ignores model BLOCKs (ADR 0009), so the cost is extra
  review work. The thresholds record this baseline, so a prompt change that improves it will
  show up in the scores.
