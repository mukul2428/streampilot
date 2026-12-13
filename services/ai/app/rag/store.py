"""Reads and writes vectors.title_embedding: the vector and full-text halves of search.

Every query filters on `model`: vectors from different models are not comparable.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from app.llm.embeddings import Vector
from app.rag.documents import METADATA_CHUNK, TitleDocument
from app.rag.text import query_words


@dataclass(frozen=True)
class StoredHit:
    title_id: str
    score: float  # cosine similarity for vector hits, ts_rank_cd for keyword hits
    metadata: dict[str, Any]


def keyword_tsquery(text: str) -> str:
    """'Something scary, in space!' -> 'scary | horror | space' for to_tsquery.

    OR, not AND: a natural-language query rarely has every word in one title, and
    ts_rank_cd still ranks titles matching more words higher. Postgres stems the words.
    Only letters and digits survive, so the query string is safe to pass to to_tsquery.
    """
    return " | ".join(query_words(text))


class VectorStore:
    def __init__(self, pool: AsyncConnectionPool) -> None:
        self._pool = pool

    async def content_hashes(self, title_ids: Sequence[str]) -> dict[str, str]:
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                "SELECT title_id::text, content_hash FROM vectors.title_embedding "
                "WHERE title_id = ANY(%s::uuid[]) AND chunk_id = %s",
                (list(title_ids), METADATA_CHUNK),
            )
            return {title_id: content_hash for title_id, content_hash in await cursor.fetchall()}

    async def upsert(
        self, documents: Sequence[TitleDocument], vectors: Sequence[Vector], *, model: str
    ) -> None:
        rows = [
            (
                doc.title_id,
                doc.chunk_id,
                model,
                doc.content,
                doc.content_hash,
                Jsonb(doc.metadata),
                vector,
            )
            for doc, vector in zip(documents, vectors, strict=True)
        ]
        async with self._pool.connection() as connection, connection.cursor() as cursor:
            await cursor.executemany(
                """
                INSERT INTO vectors.title_embedding
                    (title_id, chunk_id, model, content, content_hash, metadata, embedding)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (title_id, chunk_id) DO UPDATE SET
                    model = excluded.model,
                    content = excluded.content,
                    content_hash = excluded.content_hash,
                    metadata = excluded.metadata,
                    embedding = excluded.embedding,
                    updated_at = now()
                """,
                rows,
            )

    async def delete_except(self, keep_title_ids: Sequence[str]) -> int:
        """Remove titles that are no longer published (or no longer exist)."""
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                "DELETE FROM vectors.title_embedding WHERE NOT (title_id = ANY(%s::uuid[]))",
                (list(keep_title_ids),),
            )
            return cursor.rowcount

    async def vector_search(self, vector: Vector, *, model: str, limit: int) -> list[StoredHit]:
        """Nearest titles by cosine distance (`<=>`), served by the HNSW index."""
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT title_id::text, 1 - (embedding <=> %(vector)s) AS similarity, metadata
                FROM vectors.title_embedding
                WHERE model = %(model)s AND chunk_id = %(chunk)s
                ORDER BY embedding <=> %(vector)s
                LIMIT %(limit)s
                """,
                {"vector": vector, "model": model, "chunk": METADATA_CHUNK, "limit": limit},
            )
            return [StoredHit(row[0], float(row[1]), row[2]) for row in await cursor.fetchall()]

    async def keyword_search(self, text: str, *, model: str, limit: int) -> list[StoredHit]:
        tsquery = keyword_tsquery(text)
        if not tsquery:
            return []
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT title_id::text, ts_rank_cd(content_tsv, query) AS rank, metadata
                FROM vectors.title_embedding, to_tsquery('english', %(tsquery)s) AS query
                WHERE model = %(model)s AND chunk_id = %(chunk)s AND content_tsv @@ query
                ORDER BY rank DESC, title_id
                LIMIT %(limit)s
                """,
                {"tsquery": tsquery, "model": model, "chunk": METADATA_CHUNK, "limit": limit},
            )
            return [StoredHit(row[0], float(row[1]), row[2]) for row in await cursor.fetchall()]

    async def title_search(self, text: str, *, model: str, limit: int) -> list[StoredHit]:
        """Titles whose name looks like the query (trigram similarity, 0..1, typo-tolerant).

        `%` keeps names with similarity of at least 0.3 (pg_trgm's default) and uses the
        trigram index; it is written `%%` because psycopg uses `%` for parameters.
        """
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT title_id::text, similarity(lower(metadata->>'name'), lower(%(q)s)) AS sim,
                       metadata
                FROM vectors.title_embedding
                WHERE model = %(model)s AND chunk_id = %(chunk)s
                  AND lower(metadata->>'name') %% lower(%(q)s)
                ORDER BY sim DESC, title_id
                LIMIT %(limit)s
                """,
                {"q": text, "model": model, "chunk": METADATA_CHUNK, "limit": limit},
            )
            return [StoredHit(row[0], float(row[1]), row[2]) for row in await cursor.fetchall()]

    async def similar(self, title_id: str, *, model: str, limit: int) -> list[StoredHit] | None:
        """Titles nearest to this one's stored vector; None if the title is not embedded."""
        async with self._pool.connection() as connection:
            source = await (
                await connection.execute(
                    "SELECT embedding FROM vectors.title_embedding "
                    "WHERE title_id = %s AND chunk_id = %s AND model = %s",
                    (title_id, METADATA_CHUNK, model),
                )
            ).fetchone()
            if source is None:
                return None
            cursor = await connection.execute(
                """
                SELECT title_id::text, 1 - (embedding <=> %(vector)s) AS similarity, metadata
                FROM vectors.title_embedding
                WHERE model = %(model)s AND chunk_id = %(chunk)s AND title_id <> %(id)s
                ORDER BY embedding <=> %(vector)s
                LIMIT %(limit)s
                """,
                {
                    "vector": source[0],
                    "model": model,
                    "chunk": METADATA_CHUNK,
                    "id": title_id,
                    "limit": limit,
                },
            )
            return [StoredHit(row[0], float(row[1]), row[2]) for row in await cursor.fetchall()]

    async def count(self, *, model: str) -> int:
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "SELECT count(*) FROM vectors.title_embedding WHERE model = %s", (model,)
                )
            ).fetchone()
            return int(row[0]) if row else 0
