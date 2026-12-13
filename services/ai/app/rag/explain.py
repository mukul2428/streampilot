"""'Why this matched': one short reason per search result.

With a language model configured, one small-model call explains the top results together.
Without one (LLM_PROVIDER=fake), or if that call fails, a deterministic explanation is built
from the words the search shares with the title's genres, moods, themes and cast.
"""

import json
from dataclasses import dataclass
from typing import Any

import structlog

from app.llm.chat import Chat
from app.prompts import load_prompt
from app.rag.fusion import MatchSource
from app.rag.text import query_words, stems

log = structlog.get_logger(__name__)

PROMPT = load_prompt("why_matched", "v1")
MAX_EXPLAINED = 10  # results beyond this get the deterministic reason (cost control)
MAX_REASON_CHARS = 160


@dataclass(frozen=True)
class ExplainItem:
    title_id: str
    metadata: dict[str, Any]
    matched_by: list[MatchSource]


def heuristic_reason(query: str, item: ExplainItem) -> str:
    wanted = stems(query_words(query))
    if "TITLE" in item.matched_by:
        return "The title matches your search"
    facets = [
        *item.metadata.get("genres", []),
        *item.metadata.get("moods", []),
        *item.metadata.get("tags", []),
        *item.metadata.get("cast", []),
    ]
    shared = [facet for facet in facets if stems(facet) & wanted]
    if shared:
        return "Matches " + ", ".join(dict.fromkeys(shared))[:MAX_REASON_CHARS]
    if stems(str(item.metadata.get("name", ""))) & wanted:
        return "The title matches your search"
    if "KEYWORD" in item.matched_by:
        return "Its description mentions words from your search"
    described = [*item.metadata.get("genres", [])[:2], *item.metadata.get("moods", [])[:1]]
    if described:
        return "Close in meaning to your search: " + ", ".join(described)
    return "Close in meaning to your search"


class Explainer:
    def __init__(self, chat: Chat) -> None:
        self._chat = chat

    async def explain(self, query: str, items: list[ExplainItem]) -> dict[str, str]:
        reasons = {item.title_id: heuristic_reason(query, item) for item in items}
        if not self._chat.available or not items:
            return reasons
        try:
            reasons.update(await self._from_model(query, items[:MAX_EXPLAINED]))
        except Exception as error:  # the deterministic reasons are a fine answer
            log.warning("why_matched_fallback", error=str(error))
        return reasons

    async def _from_model(self, query: str, items: list[ExplainItem]) -> dict[str, str]:
        facts = [
            {
                "id": item.title_id,
                "type": item.metadata.get("type"),
                "genres": item.metadata.get("genres"),
                "moods": item.metadata.get("moods"),
                "themes": item.metadata.get("tags"),
                "year": item.metadata.get("releaseYear"),
            }
            for item in items
        ]
        user = json.dumps({"search": query[:200], "results": facts})
        reply = await self._chat.complete(
            PROMPT.text,
            user,
            tier="small",
            agent="why_matched",
            prompt_version=PROMPT.id,
            json_output=True,
            cache=True,  # the same search again within the TTL reuses the reasons
        )
        parsed = json.loads(reply.text)
        if not isinstance(parsed, dict):
            raise ValueError("expected a JSON object")
        wanted = {item.title_id for item in items}
        # Keep only reasons for ids we asked about, as short plain strings.
        return {
            str(key): value.strip()[:MAX_REASON_CHARS]
            for key, value in parsed.items()
            if key in wanted and isinstance(value, str) and value.strip()
        }
