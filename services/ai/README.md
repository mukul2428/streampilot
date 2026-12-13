# AI service (Python, FastAPI)

Semantic search, the LangGraph copilot and agents (enrichment, moderation), guardrails and
model-cost tracking for StreamPilot. Design notes:
[ADR 0007](../../docs/adr/0007-local-embeddings-and-ai-provider-abstraction.md) (search, providers),
[ADR 0008](../../docs/adr/0008-agents-copilot-and-mcp.md) (agents, local LLM, streaming) and
[responsible AI](../../docs/responsible-ai.md) (guardrails).

```bash
uv sync                                   # Python 3.12 + dependencies
cp .env.example .env                      # pnpm dev:up does this for you
uv run uvicorn app.main:app --reload      # http://localhost:8000/docs
uv run ruff check . && uv run ruff format --check . && uv run mypy && uv run pytest --cov=app
```

Tests start a pgvector Postgres container (Testcontainers), so they need Docker.

## Endpoints

Every endpoint except health requires the BFF's internal token (`x-internal-token`).

| Endpoint                       | Who            | Does                                                          |
| ------------------------------ | -------------- | ------------------------------------------------------------- |
| `POST /search/semantic`        | any user       | Hybrid search, `{query, limit ≤ 20}`, with a reason per hit   |
| `GET /titles/{id}/similar`     | any user       | Nearest titles by stored vector; `[]` if the title has none   |
| `POST /embed/backfill`         | admin          | Embed new and changed published titles now (409 if running)  |
| `GET /usage?days=7`            | editor, admin  | Calls, tokens, cost, cache hits and $ saved per feature and model; guardrail triggers |
| `POST /copilot/chat`           | editor, admin  | Ask the copilot `{message, threadId?, stream}`: SSE events, or JSON with `stream=false` |
| `POST /copilot/threads/{id}/confirm` | editor, admin | Approve or decline the paused write action `{approved}` (SSE or JSON) |
| `GET /copilot/threads`, `/copilot/threads/{id}/messages` | editor, admin | The caller's own threads and their messages |
| `POST /enrich/{titleId}`       | editor, admin  | Metadata proposal (validated, self-checked, with citations); stored, not applied |
| `POST /moderate/{titleId}`     | editor, admin  | Rule + LLM moderation report with a verdict (`PASS`, `REVIEW`, `BLOCK`) |
| `GET /guidelines`, `/guidelines/{name}` | any user | The editorial guidelines (markdown)                 |
| `GET /health/live`, `/ready`   | anyone         | Liveness; database check and number of embedded titles        |

## How search works

1. **Backfill** (`app/rag/backfill.py`) pages through the catalog's published movies and series,
   builds one document per title (`app/rag/documents.py`) and embeds the ones whose hash
   changed. It deletes titles that are no longer published. It runs at startup when
   `EMBED_BACKFILL_ON_START=true`, and from `uv run python -m app.cli backfill`.
2. **Search** (`app/rag/search.py`) embeds the query, then takes the 20 nearest titles
   (pgvector HNSW, cosine) and the 20 best full-text matches (Postgres `tsvector`), and merges
   them with Reciprocal Rank Fusion (`app/rag/fusion.py`).
3. **Why this matched** (`app/rag/explain.py`) gives each hit a reason. It uses one small-model
   call when `LLM_PROVIDER` is set (prompt `app/prompts/why_matched.v1.md`), and otherwise the
   words the query shares with the title's genres, moods and themes.

## How the copilot works

`app/copilot/graph.py` is a LangGraph graph:

1. **`guard_input`** runs the input guardrails (`app/guardrails`).
2. **`supervisor`** picks the agent: `search`, `analytics`, `metadata` or `moderation`. It uses
   a small-model JSON call and falls back to keywords.
3. **`agent`** runs the large model, bound to that agent's allow-listed tools
   (`app/copilot/tools.py`).
4. **`tools`** runs the tool calls, at most `COPILOT_MAX_TOOL_CALLS` per turn, each with
   `TOOL_TIMEOUT_SEC`. It returns structured errors, and it calls `interrupt()` before any
   write so the user can confirm. Threads are checkpointed in Postgres.
5. **`guard_output`** redacts PII and replaces unsafe answers.

Events stream to the client as `route`, `tool_call`, `tool_result`, `token`,
`confirmation_required`, `blocked`, `answer`, `citations`, `done` and `error`
(`app/copilot/service.py`).

Two other graphs are workflows, not agents: enrichment (`app/workflows/enrichment.py`:
retrieve → generate → validate, retried once → self-check → store) and moderation
(`app/workflows/moderation.py`). Both retrieve from the editorial guidelines
(`docs/editorial-guidelines`), which are chunked, embedded and searched like titles
(`app/rag/guidelines.py`).

Small-model calls go through a Redis **semantic cache** (`app/llm/cache.py`): a new
question whose embedding has cosine similarity ≥ 0.95 with a cached one, under the same
prompt version, reuses that answer.

Every model call is recorded in `ai.llm_call` with tokens, cost, latency and prompt version
(`app/llm/usage.py`). It is also sent to Langfuse when the `LANGFUSE_*` variables are set.

## Background jobs (content approval)

When `AI_JOBS_QUEUE_URL` is set, the service long-polls the `ai-jobs` SQS queue
(`app/jobs/`):

| Event                         | Does                                                             | Answers with        |
| ----------------------------- | ---------------------------------------------------------------- | ------------------- |
| `TitleEnrichmentRequested.v1` | Runs the metadata workflow (prompt `metadata.v2`, reviewer notes) | `TitleEnriched.v1`  |
| `TitleModerationRequested.v1` | Runs the moderation workflow on the proposed metadata            | `TitleModerated.v1` |
| `TitlePublished.v1`           | Re-embeds the title, so it is searchable at once                 | —                   |

Each event is handled once: its id is recorded in `ai.processed_event`. A result's event id is
derived from the request's id, so a retry publishes the same event, never a second one. A
message that keeps failing moves to the queue's DLQ after 5 tries. Answers go back to the
workflow through EventBridge, with the job id the workflow sent
([ADR 0009](../../docs/adr/0009-content-approval-workflow-and-telemetry.md)).

## Providers

| Setting              | Local default            | Alternatives                                    |
| -------------------- | ------------------------ | ----------------------------------------------- |
| `EMBEDDING_PROVIDER` | `local` (bge-small, 384) | `bedrock` (Titan V2), `openai`, `fake` (tests)  |
| `LLM_PROVIDER`       | `ollama` (`qwen3:4b-instruct`) | `bedrock` (Converse API), `openai`, `anthropic`, `fake` (tests: no model) |

To switch the embedding model, change `EMBEDDING_*`. If the vector size changes, also run
`uv run python -m app.cli rebuild-vectors`. Prices for models that are not built in go in
`MODEL_PRICES_JSON`.
