"""Query word handling shared by keyword search and the deterministic explanations."""

import re

# Words that say nothing about what a title is about. Without this list, a query like
# "something scary to watch" would keyword-match every synopsis that says "watch".
STOP_WORDS = frozenset(
    {
        "a", "an", "and", "are", "about", "any", "at", "for", "from", "i", "in",
        "is", "it", "like", "me", "movie", "movies", "of", "on", "or", "show",
        "shows", "series", "something", "some", "that", "the", "tonight", "to", "want",
        "watch", "with",
    }
)  # fmt: skip

# Everyday words mapped to the catalog's genre and mood vocabulary.
SYNONYMS = {
    "scary": "horror",
    "spooky": "horror",
    "frightening": "horror",
    "funny": "comedy",
    "hilarious": "comedy",
    "romantic": "romance",
    "love": "romance",
    "kids": "family",
    "children": "family",
    "suspense": "suspenseful",
    "uplifting": "feel-good",
    "cheerful": "feel-good",
    "scifi": "sci-fi",
}

MAX_QUERY_WORDS = 12


def query_words(text: str) -> list[str]:
    """Meaningful lower-case words of a query, in order, with synonyms added after each."""
    found: list[str] = []
    for word in re.findall(r"[a-z0-9]+", text.lower())[:MAX_QUERY_WORDS]:
        if word in STOP_WORDS:
            continue
        found.append(word)
        if word in SYNONYMS:
            found.extend(re.findall(r"[a-z0-9]+", SYNONYMS[word]))
    return list(dict.fromkeys(found))


def stems(words: list[str] | str) -> set[str]:
    """A crude stem for comparing words: a trailing plural 's' removed ("thrillers")."""
    if isinstance(words, str):
        words = re.findall(r"[a-z0-9]+", words.lower())
    return {word.removesuffix("s") if len(word) > 3 else word for word in words}
