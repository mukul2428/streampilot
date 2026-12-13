"""Shared test data: four catalog titles, a fake catalog service, tokens and a scripted model."""

import json
import re
from collections.abc import Callable, Sequence
from copy import deepcopy
from typing import Any

import httpx
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import Field

from app.auth import Principal, Role, sign_internal_token
from app.config import Settings
from app.llm.chat import ModelSet

SECRET = "integration-test-secret-at-least-32-chars"


def make_settings(**values: Any) -> Settings:
    """Settings for a test: never read from the developer's services/ai/.env."""
    return Settings(_env_file=None, **values)


CATALOG = "http://catalog.test"


def title(
    n: int, type_: str, name: str, genres: list[str], tags: list[str], text: str
) -> dict[str, Any]:
    return {
        "id": f"00000000-0000-4000-8000-{n:012d}",
        "slug": name.lower().replace(" ", "-"),
        "type": type_,
        "name": name,
        "synopsis": text,
        "shortSynopsis": text[:100],
        "releaseYear": 2020 + n,
        "genres": genres,
        "moods": [],
        "tags": tags,
        "cast": [],
        "languages": ["en"],
        "maturityRating": "UA13",
        "status": "PUBLISHED",
    }


SPACE_STATION = title(
    1,
    "MOVIE",
    "Orbit Station",
    ["Sci-Fi"],
    ["space", "astronauts"],
    "Astronauts on a failing space station fight to get home.",
)
NIGHT_HEIST = title(
    2,
    "MOVIE",
    "Night Heist",
    ["Thriller", "Crime"],
    ["heist", "vault"],
    "A crew robs a bank vault during a city blackout.",
)
BAKE_OFF = title(
    3,
    "MOVIE",
    "Sugar Rush",
    ["Comedy"],
    ["baking", "family"],
    "Two rival bakers enter a family baking contest.",
)
GALAXY = title(
    4,
    "SERIES",
    "Galaxy Patrol",
    ["Sci-Fi", "Adventure"],
    ["space", "aliens"],
    "A patrol ship explores space and meets aliens.",
)

TOP_ERRORS = {
    "days": 3,
    "items": [
        {
            "code": "MANIFEST_TIMEOUT",
            "count": 42,
            "titles": [{"titleId": NIGHT_HEIST["id"], "count": 30}],
        },
        {"code": "DRM_LICENSE", "count": 7, "titles": []},
    ],
}


class FakeCatalog:
    """Serves the catalog endpoints the AI service calls."""

    def __init__(self) -> None:
        self.titles = [SPACE_STATION, NIGHT_HEIST, BAKE_OFF, GALAXY]
        self.tokens: list[str] = []
        self.patches: list[dict[str, Any]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.tokens.append(request.headers.get("x-internal-token", ""))
        path = request.url.path
        by_id = {t["id"]: t for t in self.titles}
        if path == "/titles":
            if "ids" in request.url.params:
                ids = request.url.params["ids"].split(",")
                return httpx.Response(
                    200,
                    json={
                        "items": [deepcopy(by_id[i]) for i in ids if i in by_id],
                        "nextCursor": None,
                    },
                )
            of_type = [t for t in self.titles if t["type"] == request.url.params["type"]]
            start = int(request.url.params.get("cursor") or 0)
            page = of_type[start : start + 2]
            next_cursor = str(start + 2) if start + 2 < len(of_type) else None
            return httpx.Response(200, json={"items": deepcopy(page), "nextCursor": next_cursor})
        if path == "/analytics/top-errors":
            return httpx.Response(200, json=TOP_ERRORS)
        if match := re.fullmatch(r"/analytics/titles/([\w-]+)", path):
            return httpx.Response(
                200, json={"titleId": match[1], "days": [], "totals": {"starts": 10}}
            )
        if match := re.fullmatch(r"/titles/([\w-]+)", path):
            found = by_id.get(match[1])
            if found is None:
                return httpx.Response(
                    404,
                    json={
                        "statusCode": 404,
                        "code": "TITLE_NOT_FOUND",
                        "message": "Title not found",
                    },
                )
            if request.method == "PATCH":
                body = json.loads(request.content)
                self.patches.append(body)
                return httpx.Response(200, json={**deepcopy(found), **body})
            return httpx.Response(200, json=deepcopy(found))
        return httpx.Response(404, json={"code": "NOT_FOUND", "message": path})


def token(*roles: Role, user: str = "user-1") -> dict[str, str]:
    principal = Principal(user_id=user, username="tester", roles=roles)
    return {"x-internal-token": sign_internal_token(principal, SECRET, issuer="streampilot-bff")}


VIEWER = token("viewer")
EDITOR = token("editor")
ADMIN = token("admin")


class ScriptedChatModel(BaseChatModel):
    """A chat model whose replies come from a Python function of the conversation.
    Supports bind_tools (it ignores the schemas), so agents run exactly as in production."""

    reply: Callable[[Sequence[BaseMessage]], AIMessage]
    calls: list[list[BaseMessage]] = Field(default_factory=list)

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedChatModel":
        return self

    def _generate(
        self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kwargs: Any
    ) -> ChatResult:
        self.calls.append(list(messages))
        message = self.reply(messages)
        message.usage_metadata = {"input_tokens": 50, "output_tokens": 10, "total_tokens": 60}
        return ChatResult(generations=[ChatGeneration(message=message)])


def scripted_models(reply: Callable[[Sequence[BaseMessage]], AIMessage]) -> ModelSet:
    model = ScriptedChatModel(reply=reply, calls=[])
    return ModelSet("scripted", model, model, "scripted-small", "scripted-large", model, model)


VALID_PROPOSAL = {
    "synopsis": (
        "A crew plans to rob a bank vault during a city-wide blackout, "
        "but the plan depends on trust."
    ),
    "short_synopsis": "A crew robs a bank vault during a blackout.",
    "genres": ["thriller", "Crime"],
    "moods": ["Tense", "suspenseful"],
    "tags": ["Heist", "city", "heist"],
    "maturity_rating": "UA13",
    "rating_rule": "Crime stories with on-screen killing need at least UA13.",
    "note": "Used the synopsis and genres.",
}


def system_text(messages: Sequence[BaseMessage]) -> str:
    return str(messages[0].content) if messages and isinstance(messages[0], SystemMessage) else ""


def ops_reply(messages: Sequence[BaseMessage]) -> AIMessage:
    """Plays every role the service asks a model to play, recognised by its prompt."""
    system, last = system_text(messages), messages[-1]
    text = str(last.content)
    if "security filter" in system:
        return AIMessage(json.dumps({"injection": "pretend" in text.lower(), "reason": "test"}))
    if "route questions" in system:
        agent = "analytics" if "error" in text else "metadata" if "tag" in text else "search"
        return AIMessage(json.dumps({"agent": agent}))
    if "explain search results" in system:
        return AIMessage("{}")
    if "review a streaming title" in system:
        return AIMessage(
            json.dumps(
                {
                    "issues": [
                        {
                            "rule": "spoiler",
                            "severity": "REVIEW",
                            "message": "Reveals the ending.",
                            "citation": "nope#1",
                        }
                    ]
                }
            )
        )
    if "write catalog metadata" in system:
        # First attempt invalid (unknown genre), second valid: exercises the retry edge.
        bad = "previous answer was invalid" not in text
        return AIMessage(
            json.dumps({**VALID_PROPOSAL, "genres": ["Heist"]} if bad else VALID_PROPOSAL)
        )
    if "check an AI-written" in system:
        return AIMessage(json.dumps({"supported": True, "problems": []}))
    if "ops copilot" in system:
        if isinstance(last, ToolMessage):
            return AIMessage(f"Here is what I found: {text[:120]}")
        if isinstance(last, HumanMessage):
            if "error" in text:
                return AIMessage(
                    "", tool_calls=[{"name": "get_top_errors", "args": {"days": 3}, "id": "call-1"}]
                )
            if "tag" in text:
                return AIMessage(
                    "",
                    tool_calls=[
                        {
                            "name": "update_title_tags",
                            "args": {"title_id": NIGHT_HEIST["id"], "add": ["Blackout"]},
                            "id": "call-2",
                        }
                    ],
                )
            if "loop" in text:
                return AIMessage(
                    "",
                    tool_calls=[
                        {"name": "semantic_search", "args": {"query": "space"}, "id": f"call-{i}"}
                        for i in range(8)
                    ],
                )
            return AIMessage(
                "",
                tool_calls=[
                    {"name": "semantic_search", "args": {"query": text, "limit": 2}, "id": "call-3"}
                ],
            )
    return AIMessage("{}")
