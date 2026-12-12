# ADR 0007: Local embeddings by default, behind a provider abstraction

- Status: accepted
- Date: 2026-12-12

## Context

Phase 2 adds semantic search and "similar titles" (spec section 14). The spec names Amazon Bedrock
(Titan embeddings) as the provider and Langfuse for LLM tracing. Locally, that would mean an AWS
account with Bedrock model access, or an OpenAI key, plus paying for every backfill. It would
also need a self-hosted Langfuse stack (several more containers). We want `pnpm dev:up` to work
offline and for free, and the cloud providers to stay one setting away.

The spec also lists `GET /titles/:id/similar` under the catalog service. Embeddings live in the
AI service's own database (`ai`, schema `vectors`), and services do not read each other's
databases.

## Decision

- **Embeddings** go through one interface (`EmbeddingModel`) with four implementations, picked
  by `EMBEDDING_PROVIDER`:
  - `local` (the default for development): `BAAI/bge-small-en-v1.5` (MIT, 384 dimensions), run
    on the CPU with fastembed (ONNX). It is free and works offline after a one-time download of
    about 70 MB.
  - `bedrock`: Amazon Titan Text Embeddings V2, with 256, 512 or 1024 dimensions.
  - `openai`: `text-embedding-3-small` or `-large`, with the `dimensions` parameter.
  - `fake`: a deterministic hashed bag of words, used by tests.
- **Chat models** (for "why this matched") follow the same pattern (`LLM_PROVIDER`: `bedrock`
  through the Converse API, `openai`, or `fake`). With `fake`, explanations are built from the
  words a query shares with the title's genres, moods and themes. A small-model call
  (`LLM_MODEL_SMALL`, prompt `why_matched.v1`) replaces them when a provider is configured, and
  the code falls back to them if that call fails. The `anthropic` provider is refused at startup
  until Phase 3 adds it.
- **Vectors from different models are never mixed.**
  - Every row records its model, and every query filters on it.
  - The content hash includes the model, so switching models re-embeds everything.
  - A change of vector size stops the service at startup and points to
    `python -m app.cli rebuild-vectors`.
- **Cost tracking does not depend on Langfuse.**
  - Every model call writes a row to `ai.llm_call` (tokens, USD cost, latency, prompt version)
    and a log line.
  - `GET /usage` sums them by feature and model.
  - Langfuse tracing is turned on only when `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and
    `LANGFUSE_HOST` are all set; the hosted Langfuse service works.
- **`similar` is served by the AI service** (`GET /titles/{id}/similar`), not the catalog,
  because the vectors live there. The BFF's `Title.similar` calls it and loads the titles from
  the catalog.
- **Hybrid search** combines the 20 nearest titles by cosine distance (HNSW index) with the
  20 best Postgres full-text matches, merged by Reciprocal Rank Fusion (k = 60).
  - The embedded text holds what a title is about: genres, mood, themes and synopsis.
  - Names and cast are left out of the embedding, because they pull together titles with
    similar names. They are only in the full-text index.

## Consequences

- No account, key or cost is needed to run or demo Phase 2 locally. CI tests use the `fake`
  model and need neither network access nor model downloads.
- The local model is smaller than Titan V2 and cannot be compared with it. Moving to Bedrock
  means setting three variables and running `rebuild-vectors`.
- The seed data mixes genres and moods at random, so results look less coherent than they
  would on a real catalog. Search quality will be measured in Phase 5 (LLM evals).
- One more service-to-service call: the BFF calls the AI service for ids and then the catalog
  for titles (one DataLoader batch). If the AI service is down, `semanticSearch` falls back to
  the catalog's keyword search, and `similar` returns an empty list.
