"""Editorial guidelines (docs/editorial-guidelines/*.md) as a retrieval source.

Chunking: each document is split at its `##` sections. A section longer than ~500 tokens is
cut into overlapping windows (50 tokens of overlap), so a rule that straddles a cut is still
whole in one chunk. Each chunk starts with its document and section title, which keeps the
chunk understandable on its own and helps both vector and keyword matching.

Sync: on startup, chunks whose text changed are embedded; removed chunks are deleted.
Search: hybrid, like title search (vector + full text, merged with RRF).
"""

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

import structlog
from psycopg_pool import AsyncConnectionPool

from app.llm.embeddings import Embedder
from app.rag.fusion import reciprocal_rank_fusion
from app.rag.store import keyword_tsquery

log = structlog.get_logger(__name__)

MAX_CHUNK_TOKENS = 500
OVERLAP_TOKENS = 50
WORDS_PER_TOKEN = 0.75  # English averages about 0.75 words per token


@dataclass(frozen=True)
class GuidelineChunk:
    chunk_id: str  # "<doc>#<n>", e.g. "maturity-ratings#2": what citations point to
    doc: str
    heading: str
    content: str


@dataclass(frozen=True)
class GuidelineHit:
    chunk_id: str
    doc: str
    heading: str
    content: str
    score: float


def _sections(text: str) -> list[tuple[str, str]]:
    """(section heading, section text) pairs; text before the first `##` is the intro."""
    title_match = re.search(r"^#\s+(.+)$", text, re.MULTILINE)
    doc_title = title_match.group(1).strip() if title_match else "Introduction"
    parts = re.split(r"^##\s+(.+)$", text, flags=re.MULTILINE)
    sections = [(doc_title, re.sub(r"^#\s+.+$", "", parts[0], flags=re.MULTILINE).strip())]
    for index in range(1, len(parts), 2):
        sections.append((parts[index].strip(), parts[index + 1].strip()))
    return [(heading, body) for heading, body in sections if body]


def chunk_document(doc: str, text: str) -> list[GuidelineChunk]:
    max_words = int(MAX_CHUNK_TOKENS * WORDS_PER_TOKEN)
    overlap_words = int(OVERLAP_TOKENS * WORDS_PER_TOKEN)
    title_match = re.search(r"^#\s+(.+)$", text, re.MULTILINE)
    doc_title = title_match.group(1).strip() if title_match else doc
    chunks: list[GuidelineChunk] = []
    for heading, body in _sections(text):
        words = body.split()
        start = 0
        while True:
            window = " ".join(words[start : start + max_words])
            content = f"{doc_title} — {heading}\n{window}"
            chunks.append(GuidelineChunk(f"{doc}#{len(chunks) + 1}", doc, heading, content))
            if start + max_words >= len(words):
                break
            start += max_words - overlap_words
    return chunks


def load_chunks(directory: Path) -> list[GuidelineChunk]:
    if not directory.is_dir():
        log.warning("guidelines_dir_missing", path=str(directory))
        return []
    chunks: list[GuidelineChunk] = []
    for path in sorted(directory.glob("*.md")):
        chunks.extend(chunk_document(path.stem, path.read_text("utf-8")))
    return chunks


class GuidelineStore:
    def __init__(self, pool: AsyncConnectionPool, embedder: Embedder, directory: Path) -> None:
        self._pool = pool
        self._embedder = embedder
        self.directory = directory

    def documents(self) -> dict[str, str]:
        """Document name -> markdown text (for MCP resources and the ops app)."""
        if not self.directory.is_dir():
            return {}
        return {path.stem: path.read_text("utf-8") for path in sorted(self.directory.glob("*.md"))}

    async def sync(self) -> int:
        """Embed new or changed chunks, delete removed ones. Returns how many were embedded."""
        chunks = load_chunks(self.directory)
        model = self._embedder.model_id

        def fingerprint(chunk: GuidelineChunk) -> str:
            return hashlib.sha256(f"{model}\n{chunk.content}".encode()).hexdigest()

        async with self._pool.connection() as connection:
            rows = await (
                await connection.execute(
                    "SELECT chunk_id, content_hash FROM vectors.guideline_chunk"
                )
            ).fetchall()
        stored: dict[str, str] = {str(chunk_id): str(digest) for chunk_id, digest in rows}
        changed = [chunk for chunk in chunks if stored.get(chunk.chunk_id) != fingerprint(chunk)]
        if changed:
            vectors = await self._embedder.documents(
                [chunk.content for chunk in changed], agent="guidelines_sync"
            )
            async with self._pool.connection() as connection, connection.cursor() as cursor:
                await cursor.executemany(
                    """
                    INSERT INTO vectors.guideline_chunk
                        (chunk_id, doc, heading, model, content, content_hash, embedding)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (chunk_id) DO UPDATE SET
                        doc = excluded.doc, heading = excluded.heading, model = excluded.model,
                        content = excluded.content, content_hash = excluded.content_hash,
                        embedding = excluded.embedding, updated_at = now()
                    """,
                    [
                        (c.chunk_id, c.doc, c.heading, model, c.content, fingerprint(c), v)
                        for c, v in zip(changed, vectors, strict=True)
                    ],
                )
        async with self._pool.connection() as connection:
            await connection.execute(
                "DELETE FROM vectors.guideline_chunk WHERE NOT (chunk_id = ANY(%s))",
                ([chunk.chunk_id for chunk in chunks],),
            )
        log.info("guidelines_synced", chunks=len(chunks), embedded=len(changed))
        return len(changed)

    async def search(self, query: str, *, limit: int = 5) -> list[GuidelineHit]:
        model = self._embedder.model_id
        vector = await self._embedder.query(query, agent="retrieve_guidelines")
        tsquery = keyword_tsquery(query)
        async with self._pool.connection() as connection:
            by_vector = await (
                await connection.execute(
                    """
                    SELECT chunk_id, doc, heading, content, 1 - (embedding <=> %(v)s)
                    FROM vectors.guideline_chunk WHERE model = %(model)s
                    ORDER BY embedding <=> %(v)s LIMIT 20
                    """,
                    {"v": vector, "model": model},
                )
            ).fetchall()
            by_keyword = (
                await (
                    await connection.execute(
                        """
                        SELECT chunk_id, doc, heading, content, ts_rank_cd(content_tsv, q)
                        FROM vectors.guideline_chunk, to_tsquery('english', %(q)s) AS q
                        WHERE model = %(model)s AND content_tsv @@ q
                        ORDER BY 5 DESC LIMIT 20
                        """,
                        {"q": tsquery, "model": model},
                    )
                ).fetchall()
                if tsquery
                else []
            )
        rows = {row[0]: row for row in [*by_vector, *by_keyword]}
        fused = reciprocal_rank_fusion(
            {"VECTOR": [row[0] for row in by_vector], "KEYWORD": [row[0] for row in by_keyword]}
        )[:limit]
        return [
            GuidelineHit(
                chunk_id=result.id,
                doc=rows[result.id][1],
                heading=rows[result.id][2],
                content=rows[result.id][3],
                score=result.score,
            )
            for result in fused
        ]
