"""Embedding backfill: make vectors.title_embedding match the published catalog.

Reads every published movie and series from the catalog, embeds the ones that are new or
changed (by content hash, which includes the model), and deletes titles no longer published.
Running it twice in a row embeds nothing the second time.
"""

import asyncio
from dataclasses import dataclass
from typing import Any

import structlog

from app.clients.catalog import CatalogClient
from app.errors import DomainError
from app.llm.embeddings import Embedder
from app.rag.documents import SEARCHABLE_TYPES, CatalogTitle, TitleDocument, build_document
from app.rag.store import VectorStore

log = structlog.get_logger(__name__)

BATCH_SIZE = 32


@dataclass(frozen=True)
class BackfillReport:
    seen: int
    embedded: int
    unchanged: int
    removed: int


class Backfiller:
    def __init__(self, catalog: CatalogClient, embedder: Embedder, store: VectorStore) -> None:
        self._catalog = catalog
        self._embedder = embedder
        self._store = store
        self._lock = asyncio.Lock()

    @property
    def running(self) -> bool:
        return self._lock.locked()

    async def run(self) -> BackfillReport:
        if self._lock.locked():
            raise DomainError("BACKFILL_RUNNING", "A backfill is already running", 409)
        async with self._lock:
            return await self._run()

    async def _run(self) -> BackfillReport:
        seen: list[str] = []
        embedded = 0
        for title_type in SEARCHABLE_TYPES:
            async for page in self._catalog.published_titles(title_type):
                documents = [
                    build_document(CatalogTitle.from_api(item), self._embedder.model_id)
                    for item in page
                ]
                seen.extend(doc.title_id for doc in documents)
                stored = await self._store.content_hashes([doc.title_id for doc in documents])
                changed = [doc for doc in documents if stored.get(doc.title_id) != doc.content_hash]
                for start in range(0, len(changed), BATCH_SIZE):
                    await self._embed(changed[start : start + BATCH_SIZE])
                embedded += len(changed)
        removed = await self._store.delete_except(seen)
        report = BackfillReport(len(seen), embedded, len(seen) - embedded, removed)
        log.info("backfill_done", **report.__dict__)
        return report

    async def embed_title(self, item: dict[str, Any]) -> bool:
        """Embed one title as soon as it is published (TitlePublished.v1), without waiting for
        the next backfill. Returns False when the title is not searchable."""
        if item.get("type") not in SEARCHABLE_TYPES or item.get("status") != "PUBLISHED":
            return False
        document = build_document(CatalogTitle.from_api(item), self._embedder.model_id)
        await self._embed([document])
        return True

    async def _embed(self, batch: list[TitleDocument]) -> None:
        vectors = await self._embedder.documents([doc.content for doc in batch], agent="backfill")
        await self._store.upsert(batch, vectors, model=self._embedder.model_id)
