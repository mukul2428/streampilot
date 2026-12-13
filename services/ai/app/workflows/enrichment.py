"""Metadata enrichment: a fixed workflow (not an open-ended agent), built with LangGraph.

    retrieve -> generate -> validate --(invalid, first time)--> generate
                               |
                               +--(valid)--> self_check -> store

- retrieve:   the style and rating guidelines most relevant to this title, plus similar
              titles as examples of house style.
- generate:   the large model writes a JSON proposal.
- validate:   Pydantic checks it against the vocabularies and limits. One retry, with the
              validation errors fed back, then the workflow fails cleanly.
- self_check: deterministic rating checks, plus the small model checking that the proposal
              only uses facts from the title record (no invented plot or cast).
- store:      ai.metadata_proposal. A proposal never changes the title: an editor accepts,
              edits or rejects it (the review queue, Phase 4).
"""

import json
from dataclasses import dataclass
from typing import Any, TypedDict

import structlog
from langgraph.graph import END, START, StateGraph
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool
from pydantic import BaseModel, Field, ValidationError, ValidationInfo, field_validator

from app.llm.chat import Chat
from app.prompts import load_prompt
from app.rag.guidelines import GuidelineStore
from app.rag.search import SearchService
from app.workflows.moderation import rule_issues
from app.workflows.vocabulary import (
    GENRES,
    MOODS,
    SHORT_SYNOPSIS_MAX,
    SYNOPSIS_MAX,
    Rating,
    canonical_genre,
    canonical_mood,
)

log = structlog.get_logger(__name__)

GENERATE_PROMPT = load_prompt("metadata", "v2")
SELF_CHECK_PROMPT = load_prompt("metadata_self_check", "v1")
MAX_ATTEMPTS = 2


class MetadataProposal(BaseModel):
    """What the model must return. Validators enforce metadata-style.md."""

    synopsis: str = Field(min_length=40, max_length=SYNOPSIS_MAX)
    short_synopsis: str = Field(min_length=10, max_length=SHORT_SYNOPSIS_MAX)
    genres: list[str] = Field(min_length=1, max_length=3)
    moods: list[str] = Field(min_length=1, max_length=3)
    tags: list[str] = Field(min_length=2, max_length=6)
    maturity_rating: Rating
    rating_rule: str = Field(min_length=3, max_length=300, description="The rating rule relied on")
    note: str = Field(min_length=3, max_length=400, description="Which facts were used")

    @field_validator("rating_rule", "note", mode="before")
    @classmethod
    def shorten_explanations(cls, value: object, info: ValidationInfo) -> object:
        """These explain the proposal to the editor and are never published. A small model
        often writes too much here; cut it short rather than throw away a valid proposal."""
        limit = 300 if info.field_name == "rating_rule" else 400
        if isinstance(value, str) and len(value) > limit:
            return value[: limit - 1].rstrip() + "…"
        return value

    @field_validator("genres")
    @classmethod
    def known_genres(cls, values: list[str]) -> list[str]:
        result = [canonical_genre(value) for value in values]
        unknown = [value for value, genre in zip(values, result, strict=True) if genre is None]
        if unknown:
            raise ValueError(f"unknown genres {unknown}; allowed: {', '.join(GENRES)}")
        return list(dict.fromkeys(genre for genre in result if genre))

    @field_validator("moods")
    @classmethod
    def known_moods(cls, values: list[str]) -> list[str]:
        result = [canonical_mood(value) for value in values]
        unknown = [value for value, mood in zip(values, result, strict=True) if mood is None]
        if unknown:
            raise ValueError(f"unknown moods {unknown}; allowed: {', '.join(MOODS)}")
        return list(dict.fromkeys(mood for mood in result if mood))

    @field_validator("tags")
    @classmethod
    def clean_tags(cls, values: list[str]) -> list[str]:
        tags = [" ".join(value.lower().split()) for value in values]
        if any(not tag or len(tag) > 40 for tag in tags):
            raise ValueError("tags must be 1 to 40 characters")
        return list(dict.fromkeys(tags))

    @field_validator("synopsis", "short_synopsis")
    @classmethod
    def no_exclamations(cls, value: str) -> str:
        if "!" in value:
            raise ValueError("no exclamation marks (metadata-style.md)")
        return value.strip()


class SelfCheck(BaseModel):
    supported: bool
    problems: list[str] = Field(default_factory=list, max_length=10)


class EnrichmentState(TypedDict, total=False):
    title: dict[str, Any]
    requested_by: str
    reviewer_notes: str | None
    guidelines: list[dict[str, str]]
    examples: list[dict[str, Any]]
    raw: str
    attempts: int
    errors: str
    proposal: MetadataProposal
    checks: dict[str, Any]
    proposal_id: str


class EnrichmentFailedError(RuntimeError):
    pass


@dataclass(frozen=True)
class EnrichmentResult:
    id: str
    title_id: str
    proposal: MetadataProposal
    checks: dict[str, Any]
    citations: list[str]


class EnrichmentWorkflow:
    def __init__(
        self,
        pool: AsyncConnectionPool,
        chat: Chat,
        guidelines: GuidelineStore,
        search: SearchService,
    ) -> None:
        self._pool = pool
        self._chat = chat
        self._guidelines = guidelines
        self._search = search
        self._graph = self._build()

    async def run(
        self, title: dict[str, Any], *, requested_by: str, reviewer_notes: str | None = None
    ) -> EnrichmentResult:
        """`reviewer_notes`: an editor's reasons for sending the last proposal back."""
        self._chat.require()
        state: EnrichmentState = await self._graph.ainvoke(
            {
                "title": title,
                "requested_by": requested_by,
                "reviewer_notes": reviewer_notes,
                "attempts": 0,
            }
        )
        if "proposal_id" not in state:
            raise EnrichmentFailedError(
                f"the model did not return a valid proposal: {state.get('errors')}"
            )
        return EnrichmentResult(
            id=state["proposal_id"],
            title_id=str(title["id"]),
            proposal=state["proposal"],
            checks=state["checks"],
            citations=[g["id"] for g in state.get("guidelines", [])],
        )

    def _build(self) -> Any:
        graph = StateGraph(EnrichmentState)
        graph.add_node("retrieve", self._retrieve)
        graph.add_node("generate", self._generate)
        graph.add_node("validate", self._validate)
        graph.add_node("self_check", self._self_check)
        graph.add_node("store", self._store)
        graph.add_edge(START, "retrieve")
        graph.add_edge("retrieve", "generate")
        graph.add_edge("generate", "validate")
        graph.add_conditional_edges(
            "validate", self._after_validate, ["generate", "self_check", END]
        )
        graph.add_edge("self_check", "store")
        graph.add_edge("store", END)
        return graph.compile()

    async def _retrieve(self, state: EnrichmentState) -> EnrichmentState:
        title = state["title"]
        query = f"synopsis genres moods tags maturity rating {' '.join(title.get('genres') or [])}"
        hits = await self._guidelines.search(query, limit=5)
        similar = await self._search.similar(str(title["id"]), limit=3)
        return {
            "guidelines": [{"id": hit.chunk_id, "text": hit.content} for hit in hits],
            "examples": [{"titleId": hit.title_id} for hit in similar],
        }

    async def _generate(self, state: EnrichmentState) -> EnrichmentState:
        title = state["title"]
        facts = {
            key: title.get(key)
            for key in (
                "name",
                "type",
                "releaseYear",
                "synopsis",
                "cast",
                "languages",
                "genres",
                "maturityRating",
            )
        }
        payload: dict[str, Any] = {"title": facts, "guidelines": state.get("guidelines", [])}
        if state.get("reviewer_notes"):
            payload["reviewerNotes"] = state["reviewer_notes"]
        user = json.dumps(payload)
        if state.get("errors"):
            user += f"\n\nYour previous answer was invalid: {state['errors']}\nFix these problems."
        reply = await self._chat.complete(
            GENERATE_PROMPT.text,
            user,
            tier="large",
            agent="metadata",
            prompt_version=GENERATE_PROMPT.id,
            json_output=True,
        )
        return {"raw": reply.text, "attempts": state.get("attempts", 0) + 1}

    async def _validate(self, state: EnrichmentState) -> EnrichmentState:
        try:
            return {"proposal": MetadataProposal.model_validate_json(state["raw"]), "errors": ""}
        except ValidationError as error:
            problems = "; ".join(
                f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in error.errors()
            )
            log.info("metadata_proposal_invalid", attempt=state.get("attempts"), problems=problems)
            return {"errors": problems[:1000]}

    def _after_validate(self, state: EnrichmentState) -> str:
        if not state.get("errors"):
            return "self_check"
        return "generate" if state.get("attempts", 0) < MAX_ATTEMPTS else END

    async def _self_check(self, state: EnrichmentState) -> EnrichmentState:
        title, proposal = state["title"], state["proposal"]
        proposed = {
            **title,
            "synopsis": proposal.synopsis,
            "shortSynopsis": proposal.short_synopsis,
            "genres": proposal.genres,
            "moods": proposal.moods,
            "tags": proposal.tags,
            "maturityRating": proposal.maturity_rating,
        }
        rating_flags = [issue.message for issue in rule_issues(proposed)]
        checks: dict[str, Any] = {
            "schemaValid": True,
            "attempts": state.get("attempts", 1),
            "ruleFlags": rating_flags,
            "ratingChanged": proposal.maturity_rating != title.get("maturityRating"),
            "newTags": sorted(set(proposal.tags) - set(title.get("tags") or [])),
        }
        try:
            reply = await self._chat.complete(
                SELF_CHECK_PROMPT.text,
                json.dumps(
                    {
                        "record": {
                            k: title.get(k) for k in ("name", "synopsis", "cast", "releaseYear")
                        },
                        "proposal": proposal.model_dump(),
                    }
                ),
                tier="small",
                agent="metadata_self_check",
                prompt_version=SELF_CHECK_PROMPT.id,
                json_output=True,
            )
            verdict = SelfCheck.model_validate_json(reply.text)
            checks["factsSupported"] = verdict.supported
            checks["selfCheckProblems"] = verdict.problems
        except Exception as error:  # the proposal is still useful; the editor sees this
            log.warning("metadata_self_check_failed", error=str(error))
            checks["factsSupported"] = None
            checks["selfCheckProblems"] = ["self-check unavailable"]
        return {"checks": checks}

    async def _store(self, state: EnrichmentState) -> EnrichmentState:
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "INSERT INTO ai.metadata_proposal (title_id, proposal, checks, requested_by) "
                    "VALUES (%s, %s, %s, %s) RETURNING id::text",
                    (
                        state["title"]["id"],
                        Jsonb(state["proposal"].model_dump()),
                        Jsonb(state["checks"]),
                        state["requested_by"],
                    ),
                )
            ).fetchone()
        if row is None:  # INSERT ... RETURNING always returns a row
            raise RuntimeError("insert returned no row")
        log.info("metadata_proposal_stored", title_id=state["title"]["id"], proposal_id=row[0])
        return {"proposal_id": str(row[0])}
