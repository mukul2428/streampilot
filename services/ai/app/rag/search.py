"""Hybrid semantic search and 'similar titles'.

search(): embed the query, take the 20 nearest titles by vector and the 20 best full-text
matches, merge them with Reciprocal Rank Fusion, and explain the top results.
"""

from dataclasses import dataclass

from app.llm.embeddings import Embedder
from app.rag.explain import Explainer, ExplainItem
from app.rag.fusion import MatchSource, reciprocal_rank_fusion
from app.rag.store import StoredHit, VectorStore

CANDIDATES_PER_METHOD = 20


@dataclass(frozen=True)
class SearchHit:
    title_id: str
    score: float  # RRF score: only the order is meaningful
    matched_by: list[MatchSource]
    why: str


@dataclass(frozen=True)
class SimilarHit:
    title_id: str
    score: float  # cosine similarity, 1 = identical


class SearchService:
    def __init__(self, embedder: Embedder, store: VectorStore, explainer: Explainer) -> None:
        self._embedder = embedder
        self._store = store
        self._explainer = explainer

    async def search(self, query: str, *, limit: int) -> list[SearchHit]:
        model = self._embedder.model_id
        vector = await self._embedder.query(query, agent="semantic_search")
        by_vector = await self._store.vector_search(
            vector, model=model, limit=CANDIDATES_PER_METHOD
        )
        by_keyword = await self._store.keyword_search(
            query, model=model, limit=CANDIDATES_PER_METHOD
        )

        metadata = {hit.title_id: hit.metadata for hit in [*by_vector, *by_keyword]}
        fused = reciprocal_rank_fusion(
            {
                "VECTOR": [hit.title_id for hit in by_vector],
                "KEYWORD": [hit.title_id for hit in by_keyword],
            }
        )[:limit]

        reasons = await self._explainer.explain(
            query, [ExplainItem(f.id, metadata[f.id], f.sources) for f in fused]
        )
        return [SearchHit(f.id, f.score, f.sources, reasons[f.id]) for f in fused]

    async def similar(self, title_id: str, *, limit: int) -> list[SimilarHit]:
        """Nearest titles to one we have embedded; [] for a title we have not."""
        hits: list[StoredHit] | None = await self._store.similar(
            title_id, model=self._embedder.model_id, limit=limit
        )
        return [SimilarHit(hit.title_id, hit.score) for hit in hits or []]
