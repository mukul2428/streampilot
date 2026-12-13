"""Reciprocal Rank Fusion (RRF): merge ranked lists without comparing their scores.

Vector similarity and full-text rank are on different scales, so we use only positions:
each list adds 1 / (k + rank) for every item it contains. An item ranked well by both
lists beats one ranked first by only one. k=60 is the value from the original paper
(Cormack et al., 2009); it softens the gap between rank 1 and rank 2.
"""

from dataclasses import dataclass, field
from typing import Literal

RRF_K = 60

# TITLE: the name looks like the query; VECTOR: close in meaning; KEYWORD: shares words.
MatchSource = Literal["TITLE", "VECTOR", "KEYWORD"]


@dataclass
class FusedResult:
    id: str
    score: float = 0.0
    # Which lists found it, e.g. ["VECTOR", "KEYWORD"].
    sources: list[MatchSource] = field(default_factory=list)


def reciprocal_rank_fusion(
    rankings: dict[MatchSource, list[str]], k: int = RRF_K
) -> list[FusedResult]:
    """`rankings` maps a source name to ids, best first. Returns all ids, best first."""
    fused: dict[str, FusedResult] = {}
    for source, ids in rankings.items():
        for rank, item_id in enumerate(ids, start=1):
            result = fused.setdefault(item_id, FusedResult(item_id))
            result.score += 1 / (k + rank)
            result.sources.append(source)
    # Ties keep first-seen order (sorted is stable), so the first list breaks ties.
    return sorted(fused.values(), key=lambda result: result.score, reverse=True)
