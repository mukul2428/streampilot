"""The controlled vocabularies and limits from docs/editorial-guidelines/metadata-style.md and
maturity-ratings.md, as code. AI proposals are validated against these, so a model cannot
invent a genre or exceed a length limit, whatever its prompt says."""

from typing import Literal

GENRES = (
    "Drama", "Comedy", "Thriller", "Action", "Sci-Fi", "Romance", "Documentary",
    "Animation", "Crime", "Fantasy", "Horror", "Family", "Mystery", "Adventure",
)  # fmt: skip
MOODS = (
    "feel-good", "dark", "suspenseful", "heartwarming", "thought-provoking", "funny",
    "romantic", "inspiring", "tense", "nostalgic", "mind-bending", "uplifting",
)  # fmt: skip

Rating = Literal["U", "UA7", "UA13", "UA16", "A"]
RATINGS: tuple[Rating, ...] = ("U", "UA7", "UA13", "UA16", "A")

SYNOPSIS_MAX = 600
SHORT_SYNOPSIS_MAX = 160


def rating_rank(rating: str) -> int:
    """0 for U ... 4 for A; -1 for an unknown value."""
    return RATINGS.index(rating) if rating in RATINGS else -1


def canonical_genre(value: str) -> str | None:
    """ "sci fi" -> "Sci-Fi"; None when it is not in the vocabulary."""
    key = value.strip().lower().replace(" ", "-")
    return next((genre for genre in GENRES if genre.lower() == key), None)


def canonical_mood(value: str) -> str | None:
    key = value.strip().lower().replace(" ", "-")
    return key if key in MOODS else None
