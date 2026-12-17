# ADR 0008: Agents, copilot and MCP: local LLM, LangGraph design, transport choices

- Status: accepted
- Date: 2026-12-13

## Context

Phase 3 adds the LangGraph agents, the ops copilot, guardrails, the semantic cache and the MCP
server (spec sections 8.1–8.5 and 9). Several spec choices do not fit a free, offline
`pnpm dev:up`, and some details the spec leaves open:

- The spec's providers (Bedrock, OpenAI, Anthropic) all need an account and cost money per call.
- The analytics tools need playback data, but the telemetry pipeline (Kafka → consumer →
  `PlaybackDailyStats`) is Phase 4.
- `list_review_queue` reads Camunda user tasks, and Camunda is also Phase 4.
- The spec names `@modelcontextprotocol/sdk`. Its v2 successor is now the stable line.
- Browsers' `EventSource` can only send GET requests, with no body and no custom headers.

## Decision

### A local LLM by default: Ollama with `qwen3:4b-instruct`

- `LLM_PROVIDER` gains `ollama` (the default in `.env.example`), next to `bedrock`, `openai`,
  `anthropic` and `fake` (tests and CI). Model ids still come from `LLM_MODEL_LARGE` and
  `LLM_MODEL_SMALL`, and nothing is hard-coded. `dev-up.sh` pulls the model if it is missing
  (about 2.5 GB) and warns, without failing, if Ollama is not installed or not running.
- **Why the instruct model, not `qwen3:4b`:** with tools bound, the hybrid "thinking" variant
  spent its whole token budget reasoning in the message content and made no tool call (about
  30 s per turn). Neither `reasoning=False` nor `/no_think` fixed this reliably. The instruct
  variant routes and calls tools correctly in about 2 s on a laptop.
- Both tiers use the same small model locally. The model router (small model for routing and
  classification, large model for generation) still applies: with a cloud provider, the two
  tiers are just different models.
- Local calls cost $0 (`FREE_PROVIDERS` in `prices.py`). The semantic cache still counts hits,
  but "$ saved" shows real numbers only with a paid provider.

### LangGraph: a workflow graph and an agentic graph

- **Copilot (agentic):** `guard_input → supervisor → agent ⇄ tools → guard_output`.
  - **Supervisor:** the small model returns JSON naming one of four agents (`search`,
    `analytics`, `metadata`, `moderation`). If the JSON is unusable, a keyword router takes over.
  - **Agent:** one node, parameterized by the chosen agent's prompt and its **tool
    allow-list**. Each agent's tools are bound to the model, so the model cannot call any
    other tool. This replaces four near-identical subgraphs.
  - **Tools:** each tool call is checked (role, schema, budget, timeout) and returns a
    structured error the model can read. At most `COPILOT_MAX_TOOL_CALLS` (6) calls per turn.
  - **Writes:** a write tool (`update_title_tags`) calls `interrupt()` before running. The
    thread is checkpointed in Postgres (`AsyncPostgresSaver`), and the ops UI shows
    Approve/Decline. The action runs only on `Command(resume=…)` with an approval.
- **Enrichment (workflow):** `retrieve → generate → validate`. On a validation failure it
  goes back to `generate` once, then to `self_check → store`. The output is a stored
  _proposal_ with its checks and citations. Nothing is written to the catalog: a human applies
  it (in the review screen, Phase 4).
- **Moderation:** rule checks (PII, unsafe content, injection, lengths, vocabulary, rating vs
  content), plus an LLM review grounded in retrieved guideline chunks. The LLM's citations
  must come from the retrieved set; others are dropped.

### Seeded analytics until the telemetry pipeline exists

- The catalog owns `PlaybackDailyStats` and the new `PlaybackErrorDailyStats`. It serves
  `GET /analytics/titles/:id` and `GET /analytics/top-errors`, which the spec already lists
  under the catalog.
- The seed writes 30 days of deterministic synthetic data ending today. It includes a
  `MANIFEST_TIMEOUT` spike on three titles over the last three days, so "why are errors up?"
  has a real answer. (It was five days until Phase 7; a spike longer than the 3-day window
  could be hidden by weekend traffic in the window before it.)
- Phase 4 replaces the seed with the Kafka consumer. The API stays the same.

### Copilot streaming: SSE over POST, proxied twice

- Flow: browser → ops `/api/copilot` (adds the user's token on the server; see ADR 0006) →
  BFF `POST /copilot/stream` (verifies the token, signs the internal token) → AI
  `POST /copilot/chat`.
- **POST instead of GET:** the question would otherwise go in a URL, where it would be
  logged and length-limited. The browser reads the stream with `fetch` and a reader
  instead of `EventSource`.
- **Not GraphQL subscriptions:** a one-way, one-request stream does not need a WebSocket
  server. The non-streaming GraphQL mutations (`askCopilot`, `confirmCopilotAction`) stay
  for other clients.

### MCP server: TypeScript SDK v2, stateless HTTP

- `@modelcontextprotocol/server` 2.x with the `@modelcontextprotocol/node` adapter, instead
  of the v1 `@modelcontextprotocol/sdk` (v2 is the stable line; v1 gets fixes only). Both
  ship CommonJS builds, so the service follows ADR 0003.
- **stdio:** a fixed service identity whose role comes from `MCP_STDIO_ROLE`.
- **Streamable HTTP:** the caller's Keycloak token is verified with the shared
  `@streampilot/auth` verifier, and each request gets its own server (`sessionIdGenerator:
undefined`). No session store, no sticky routing. The cost is no server-initiated
  messages, and the read-only tools do not need any.
- Tools call the catalog and AI REST APIs with an internal token for the caller, the same
  way the BFF does. They never touch a database, and downstream role checks apply unchanged.
- `@streampilot/auth` gains a `core` entry point without NestJS, so a non-Nest service can
  use it without installing Nest.
- **`list_review_queue` is deferred to Phase 4**, together with the review queue it reads.

## Consequences

- `pnpm dev:up` runs everything offline. The first run downloads the embedding model
  (~70 MB) and the LLM (~2.5 GB). Without Ollama, search still works and the agents answer
  `LLM_UNAVAILABLE`.
- A 4B local model is weaker than a hosted large model: answers are shorter, and routing
  sometimes needs the keyword fallback. Switching `LLM_PROVIDER` to a hosted model improves
  quality with no code change.
- Seeded analytics are synthetic. The numbers are only as meaningful as the seed script.
