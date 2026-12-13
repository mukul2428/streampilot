"""Hybrid semantic search and 'similar titles'.

search() finds candidates three ways, 20 each:
- TITLE: names that look like the query (trigram similarity, tolerant of typos),
- VECTOR: nearest in meaning (embeddings),
- KEYWORD: sharing words with the description (Postgres full text),
then merges the three lists with Reciprocal Rank Fusion and explains the top results.

One rule sits on top: a strong title match (an exact name, or one with a small typo) always
comes first. Someone who types a title wants that title, however the other lists rank it.
"""

from dataclasses import dataclass

from app.llm.embeddings import Embedder
from app.rag.explain import Explainer, ExplainItem
from app.rag.fusion import MatchSource, reciprocal_rank_fusion
from app.rag.store import StoredHit, VectorStore

CANDIDATES_PER_METHOD = 20
# Name similarity at or above this counts as "the user typed this title" (1.0 = exact).
STRONG_TITLE_MATCH = 0.5


@dataclass(frozen=True)
class SearchHit:
    title_id: str
    score: float  # only the order is meaningful (strong title matches score above 1)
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
        by_title = await self._store.title_search(query, model=model, limit=CANDIDATES_PER_METHOD)
        by_vector = await self._store.vector_search(
            vector, model=model, limit=CANDIDATES_PER_METHOD
        )
        by_keyword = await self._store.keyword_search(
            query, model=model, limit=CANDIDATES_PER_METHOD
        )

        metadata = {hit.title_id: hit.metadata for hit in [*by_title, *by_vector, *by_keyword]}
        fused = reciprocal_rank_fusion(
            {
                "TITLE": [hit.title_id for hit in by_title],
                "VECTOR": [hit.title_id for hit in by_vector],
                "KEYWORD": [hit.title_id for hit in by_keyword],
            }
        )
        # Strong title matches first, best match first; then everything else in RRF order.
        # Their score is 1 + similarity so the scores still decrease down the list.
        strong = {hit.title_id: hit.score for hit in by_title if hit.score >= STRONG_TITLE_MATCH}
        for result in fused:
            if result.id in strong:
                result.score = 1 + strong[result.id]
        ranked = sorted(fused, key=lambda result: result.score, reverse=True)[:limit]

        reasons = await self._explainer.explain(
            query, [ExplainItem(r.id, metadata[r.id], r.sources) for r in ranked]
        )
        return [SearchHit(r.id, r.score, r.sources, reasons[r.id]) for r in ranked]

    async def similar(self, title_id: str, *, limit: int) -> list[SimilarHit]:
        """Nearest titles to one we have embedded; [] for a title we have not."""
        hits: list[StoredHit] | None = await self._store.similar(
            title_id, model=self._embedder.model_id, limit=limit
        )
        return [SimilarHit(hit.title_id, hit.score) for hit in hits or []]
