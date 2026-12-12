"""Turns a catalog title into the text we embed and index.

One document per title for now (chunk "metadata"): name, year, genres, moods, tags, cast and
synopsis. Movies and series are short enough to embed whole; Phase 3 adds more chunk kinds.
"""

import hashlib
import json
from dataclasses import dataclass
from typing import Any

METADATA_CHUNK = "metadata"
SEARCHABLE_TYPES = ("MOVIE", "SERIES")  # episodes are found through their series


@dataclass(frozen=True)
class CatalogTitle:
    """The fields of the catalog's TitleDto that retrieval uses."""

    id: str
    slug: str
    type: str
    name: str
    synopsis: str
    release_year: int | None
    genres: tuple[str, ...]
    moods: tuple[str, ...]
    tags: tuple[str, ...]
    cast: tuple[str, ...]
    languages: tuple[str, ...]
    maturity_rating: str

    @classmethod
    def from_api(cls, data: dict[str, Any]) -> "CatalogTitle":
        return cls(
            id=str(data["id"]),
            slug=str(data["slug"]),
            type=str(data["type"]),
            name=str(data["name"]),
            synopsis=str(data.get("synopsis") or ""),
            release_year=data.get("releaseYear"),
            genres=tuple(data.get("genres") or ()),
            moods=tuple(data.get("moods") or ()),
            tags=tuple(data.get("tags") or ()),
            cast=tuple(member["name"] for member in data.get("cast") or ()),
            languages=tuple(data.get("languages") or ()),
            maturity_rating=str(data.get("maturityRating") or ""),
        )


@dataclass(frozen=True)
class TitleDocument:
    title_id: str
    chunk_id: str
    content: str
    content_hash: str
    metadata: dict[str, Any]


def document_text(title: CatalogTitle) -> str:
    """What the title is about. The name and cast are left out on purpose: they say little
    about content and would pull together unrelated titles with similar names. They are
    still searchable: the full-text index adds them (see ensure_vector_table)."""
    kind = "Series" if title.type == "SERIES" else "Movie"
    lines = [f"{kind}."]
    if title.genres:
        lines.append(f"Genres: {', '.join(title.genres)}.")
    if title.moods:
        lines.append(f"Mood: {', '.join(title.moods)}.")
    if title.tags:
        lines.append(f"Themes: {', '.join(title.tags)}.")
    lines.append(title.synopsis)
    return "\n".join(lines)


def build_document(title: CatalogTitle, model_id: str) -> TitleDocument:
    """The hash covers the model, the text and the metadata: if any of them changes, the
    backfill rewrites the row (a name change must reach the full-text index too)."""
    content = document_text(title)
    metadata = {
        "name": title.name,
        "slug": title.slug,
        "type": title.type,
        "releaseYear": title.release_year,
        "genres": list(title.genres),
        "moods": list(title.moods),
        "tags": list(title.tags),
        "cast": list(title.cast[:5]),
    }
    fingerprint = json.dumps([model_id, content, metadata], sort_keys=True)
    content_hash = hashlib.sha256(fingerprint.encode()).hexdigest()
    return TitleDocument(title.id, METADATA_CHUNK, content, content_hash, metadata)
