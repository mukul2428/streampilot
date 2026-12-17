# ADR 0014: Vectors in Postgres with pgvector, not OpenSearch

- Status: accepted
- Date: 2026-12-17

## Context

Semantic search, the copilot's retrieval and the moderation agent's guideline lookup all need
nearest-neighbour search over embeddings, combined with keyword search: a query like "Title 2"
must find the title by name, and "a slow-burn heist in winter" by meaning.

The usual AWS candidates:

- **pgvector** in the Postgres the platform already runs (RDS).
- **Amazon OpenSearch** (a domain, or Serverless): a search engine with k-NN vectors, BM25
  and its own hybrid queries.
- A dedicated vector database (Pinecone and others), a third-party service.

The data is small: a few hundred titles and episodes and a few hundred guideline chunks, each
one vector.

## Decision

pgvector, in the AI service's own Postgres database (schema `vectors`):

- **Hybrid search in one database.** An HNSW index (cosine) gives the vector candidates and a
  generated `tsvector` column gives the full-text candidates, from the same tables;
  Reciprocal Rank Fusion merges the two lists (`app/rag/fusion.py`). No second system to keep
  in sync with the catalog.
- **One place for the AI service's data.** The vectors live next to its other tables (jobs,
  conversations, guardrail log), so one backup, one migration path and one connection pool
  cover them all.
- **No new infrastructure.** Locally it is the `pgvector/pgvector` image; on AWS the same RDS
  instance (about $14 a month) that holds the catalog. A running OpenSearch domain or
  Serverless collection costs more each month than that whole instance.
- **Swappable.** The search code is in one module (`app/rag`). The vector size follows the
  configured embedding model, and `rebuild-vectors` re-embeds everything after a model change
  (ADR 0007).

## Consequences

- Search quality is measured, not assumed: recall@5 0.995, recall@10 1.0 and MRR 0.976 on the
  62-query eval set, checked on every PR (evals/).
- Postgres does the vector work on the same instance as the catalog. At this size that is
  milliseconds; at millions of vectors or heavy query load, move search to OpenSearch or a
  read replica.
- Postgres full-text search is simpler than OpenSearch's analyzers (no per-field boosting,
  synonyms or language detection). Typos are covered by the vectors and the title match.
