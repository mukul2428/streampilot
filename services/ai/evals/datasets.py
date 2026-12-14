"""Load the eval datasets from the repository's evals/ folder (plain JSON, reviewed like code)."""

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import yaml

EVALS_DIR = Path(__file__).resolve().parents[3] / "evals"
DATASETS_DIR = EVALS_DIR / "datasets"


def _jsonl(name: str) -> list[dict[str, Any]]:
    path = DATASETS_DIR / name
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def title_id(slug: str) -> str:
    """A stable id per eval title, so runs and reports are comparable."""
    return str(uuid5(NAMESPACE_URL, f"streampilot-eval:{slug}"))


@dataclass(frozen=True)
class SearchCase:
    id: str
    kind: str  # title, typo, theme, genre_mood, cast
    query: str
    relevant: tuple[str, ...]  # slugs, best first


@dataclass(frozen=True)
class ModerationCase:
    id: str
    kind: str
    needs_model: bool  # only a reader can see the issue: scored in the LLM suite
    title: dict[str, Any]
    verdict: str  # PASS, REVIEW or BLOCK
    rules: tuple[str, ...]


@dataclass(frozen=True)
class CopilotCase:
    id: str
    question: str
    role: str
    agents: tuple[str, ...]  # any of these specialists is a correct route
    first_tools: tuple[str, ...]  # any of these is a correct first tool; empty: no tool


def search_catalog() -> list[dict[str, Any]]:
    """The eval catalog as the catalog service would return it (published titles)."""
    data = json.loads((DATASETS_DIR / "search-catalog.json").read_text())
    return [
        {**title, "id": title_id(title["slug"]), "status": "PUBLISHED"} for title in data["titles"]
    ]


def search_cases() -> list[SearchCase]:
    return [
        SearchCase(row["id"], row["kind"], row["query"], tuple(row["relevant"]))
        for row in _jsonl("search.jsonl")
    ]


def moderation_cases() -> list[ModerationCase]:
    return [
        ModerationCase(
            row["id"],
            row["kind"],
            bool(row["needsModel"]),
            {**row["title"], "id": title_id(row["id"])},
            row["expected"]["verdict"],
            tuple(row["expected"]["rules"]),
        )
        for row in _jsonl("moderation.jsonl")
    ]


def copilot_cases() -> list[CopilotCase]:
    return [
        CopilotCase(
            row["id"],
            row["question"],
            row["role"],
            tuple(row["expected"]["agents"]),
            tuple(row["expected"]["firstTools"]),
        )
        for row in _jsonl("copilot-tools.jsonl")
    ]


def thresholds() -> dict[str, dict[str, dict[str, float]]]:
    """suite group (fast, llm) -> suite -> metric -> minimum."""
    loaded: dict[str, dict[str, dict[str, float]]] = yaml.safe_load(
        (EVALS_DIR / "thresholds.yaml").read_text()
    )
    return loaded
