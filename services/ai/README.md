# AI service (Python, FastAPI)

Semantic search, similar titles and model-cost tracking for StreamPilot. Phase 3 adds the
LangGraph agents. Design notes: [ADR 0007](../../docs/adr/0007-local-embeddings-and-ai-provider-abstraction.md).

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
| `GET /usage?days=7`            | editor, admin  | Model calls, tokens and USD cost per feature and model        |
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

Every model call is recorded in `ai.llm_call` with tokens, cost, latency and prompt version
(`app/llm/usage.py`). It is also sent to Langfuse when the `LANGFUSE_*` variables are set.

## Providers

| Setting              | Local default            | Alternatives                                    |
| -------------------- | ------------------------ | ----------------------------------------------- |
| `EMBEDDING_PROVIDER` | `local` (bge-small, 384) | `bedrock` (Titan V2), `openai`, `fake` (tests)  |
| `LLM_PROVIDER`       | `fake` (no model)        | `bedrock` (Converse API), `openai`              |

To switch the embedding model, change `EMBEDDING_*`. If the vector size changes, also run
`uv run python -m app.cli rebuild-vectors`. Prices for models that are not built in go in
`MODEL_PRICES_JSON`.
