"""The eval metrics: small, pure functions, so each one is easy to check by hand.

Retrieval
- recall@k: the share of a query's relevant titles found in the first k results.
- reciprocal rank: 1 / position of the first relevant result (0 if none in the list);
  its mean over queries is MRR. It rewards putting a right answer first.

Classification (moderation, routing)
- precision: of what we flagged, how much should have been flagged.
- recall: of what should have been flagged, how much we flagged.
- accuracy: exact matches / cases.
"""

from collections.abc import Sequence
from dataclasses import dataclass


def recall_at_k(ranked: Sequence[str], relevant: Sequence[str], k: int) -> float:
    if not relevant:
        raise ValueError("a query needs at least one relevant item")
    found = set(ranked[:k]) & set(relevant)
    return len(found) / len(set(relevant))


def reciprocal_rank(ranked: Sequence[str], relevant: Sequence[str]) -> float:
    wanted = set(relevant)
    for position, item in enumerate(ranked, start=1):
        if item in wanted:
            return 1 / position
    return 0.0


def mean(values: Sequence[float]) -> float:
    return sum(values) / len(values) if values else 0.0


@dataclass(frozen=True)
class Counts:
    """Confusion counts for one positive class (e.g. "needs a person's attention")."""

    true_positive: int = 0
    false_positive: int = 0
    false_negative: int = 0
    true_negative: int = 0

    def add(self, *, expected: bool, predicted: bool) -> "Counts":
        return Counts(
            self.true_positive + (expected and predicted),
            self.false_positive + (not expected and predicted),
            self.false_negative + (expected and not predicted),
            self.true_negative + (not expected and not predicted),
        )

    @property
    def precision(self) -> float:
        flagged = self.true_positive + self.false_positive
        return self.true_positive / flagged if flagged else 1.0  # flagged nothing: nothing wrong

    @property
    def recall(self) -> float:
        actual = self.true_positive + self.false_negative
        return self.true_positive / actual if actual else 1.0  # nothing to find: nothing missed


def accuracy(matches: Sequence[bool]) -> float:
    return sum(matches) / len(matches) if matches else 0.0
