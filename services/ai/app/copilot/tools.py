"""The tools the copilot's agents may call.

Each tool is a typed function with a Pydantic argument schema (sent to the model as the
tool's JSON schema). The executor (`run_tool`) is the only place a tool runs, and it:
- validates the model's arguments against the schema,
- checks the caller's role for tools that need one,
- enforces a timeout,
- turns every failure into a structured error the model can read ({"error": {"code", ...}}),
  instead of an exception that would end the conversation.

Read-only analytics tools take parameters, never SQL: the model cannot write a query.
The one write tool (update_title_tags) runs only after the user confirms it (see graph.py),
and with the user's own identity, so the catalog enforces their role too.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

import structlog
from pydantic import BaseModel, Field, ValidationError

from app.auth import Principal, Role
from app.clients.catalog import CatalogClient, CatalogRequestError, CatalogUnavailableError
from app.llm.usage import UsageRecorder
from app.rag.guidelines import GuidelineStore
from app.rag.search import SearchService
from app.workflows.enrichment import EnrichmentFailedError, EnrichmentWorkflow
from app.workflows.moderation import ModerationWorkflow

log = structlog.get_logger(__name__)

AgentName = Literal["search", "analytics", "metadata", "moderation"]
TITLE_FIELDS = (
    "id",
    "name",
    "type",
    "status",
    "releaseYear",
    "maturityRating",
    "genres",
    "moods",
    "tags",
    "shortSynopsis",
    "synopsis",
)


@dataclass(frozen=True)
class Citation:
    kind: Literal["title", "guideline"]
    id: str
    label: str

    def to_json(self) -> dict[str, str]:
        return {"kind": self.kind, "id": self.id, "label": self.label}


@dataclass
class ToolResult:
    data: Any
    citations: list[Citation] = field(default_factory=list)


@dataclass(frozen=True)
class ToolDeps:
    catalog: CatalogClient
    search: SearchService
    guidelines: GuidelineStore
    usage: UsageRecorder
    enrichment: EnrichmentWorkflow
    moderation: ModerationWorkflow
    timeout_sec: float


ToolFn = Callable[[ToolDeps, Principal, Any], Awaitable[ToolResult]]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    args: type[BaseModel]
    run: ToolFn
    roles: tuple[Role, ...] = ()
    writes: bool = False  # needs the user's confirmation first

    def schema(self) -> dict[str, Any]:
        """The OpenAI-style tool definition every LangChain chat model accepts in bind_tools."""
        parameters = self.args.model_json_schema()
        parameters.pop("title", None)
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": parameters,
            },
        }


class ToolError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def title_summary(title: dict[str, Any]) -> dict[str, Any]:
    return {key: title.get(key) for key in TITLE_FIELDS if key in title}


def title_citation(title: dict[str, Any]) -> Citation:
    return Citation("title", str(title["id"]), str(title.get("name") or title["id"]))


# ----- argument schemas ---------------------------------------------------------------------


class TitleIdArgs(BaseModel):
    title_id: str = Field(
        description="The title's id (a UUID), as returned by other tools",
        min_length=36,
        max_length=36,
    )


class SearchArgs(BaseModel):
    query: str = Field(
        description="What to look for, in plain words, or a title's name",
        min_length=1,
        max_length=200,
    )
    limit: int = Field(default=5, ge=1, le=10)


class SimilarArgs(TitleIdArgs):
    limit: int = Field(default=5, ge=1, le=10)


class GuidelineArgs(BaseModel):
    query: str = Field(
        description="The topic, e.g. 'rating for horror'", min_length=1, max_length=300
    )


class AnalyticsArgs(TitleIdArgs):
    days: int = Field(default=7, ge=1, le=90, description="How many days back")


class TopErrorsArgs(BaseModel):
    days: int = Field(default=7, ge=1, le=90)
    limit: int = Field(default=5, ge=1, le=20)


class UsageArgs(BaseModel):
    days: int = Field(default=7, ge=1, le=90)


class FlagArgs(TitleIdArgs):
    message: str = Field(description="The problem, in one sentence", min_length=3, max_length=400)
    severity: Literal["REVIEW", "BLOCK"] = "REVIEW"


class TagChangeArgs(TitleIdArgs):
    add: list[str] = Field(
        default_factory=list, max_length=6, description="Tags to add (lower case)"
    )
    remove: list[str] = Field(default_factory=list, max_length=20, description="Tags to remove")


# ----- tools --------------------------------------------------------------------------------


async def get_title(deps: ToolDeps, who: Principal, args: TitleIdArgs) -> ToolResult:
    title = await deps.catalog.title(args.title_id, as_user=who)
    return ToolResult(title_summary(title), [title_citation(title)])


async def semantic_search(deps: ToolDeps, who: Principal, args: SearchArgs) -> ToolResult:
    hits = await deps.search.search(args.query, limit=args.limit)
    titles = {
        t["id"]: t
        for t in await deps.catalog.titles_by_ids([h.title_id for h in hits], as_user=who)
    }
    results = [
        {"titleId": hit.title_id, "name": titles.get(hit.title_id, {}).get("name"), "why": hit.why}
        for hit in hits
    ]
    return ToolResult(
        results, [title_citation(titles[h.title_id]) for h in hits if h.title_id in titles]
    )


async def search_similar_titles(deps: ToolDeps, who: Principal, args: SimilarArgs) -> ToolResult:
    hits = await deps.search.similar(args.title_id, limit=args.limit)
    titles = {
        t["id"]: t
        for t in await deps.catalog.titles_by_ids([h.title_id for h in hits], as_user=who)
    }
    results = [
        {
            "titleId": hit.title_id,
            "name": titles.get(hit.title_id, {}).get("name"),
            "similarity": round(hit.score, 3),
        }
        for hit in hits
    ]
    return ToolResult(
        results, [title_citation(titles[h.title_id]) for h in hits if h.title_id in titles]
    )


async def retrieve_guidelines(deps: ToolDeps, who: Principal, args: GuidelineArgs) -> ToolResult:
    hits = await deps.guidelines.search(args.query, limit=4)
    return ToolResult(
        [{"chunkId": h.chunk_id, "section": h.heading, "text": h.content} for h in hits],
        [Citation("guideline", h.chunk_id, f"{h.doc}: {h.heading}") for h in hits],
    )


async def get_title_analytics(deps: ToolDeps, who: Principal, args: AnalyticsArgs) -> ToolResult:
    stats = await deps.catalog.title_analytics(args.title_id, args.days, as_user=who)
    title = await deps.catalog.title(args.title_id, as_user=who)
    return ToolResult(stats, [title_citation(title)])


async def get_top_errors(deps: ToolDeps, who: Principal, args: TopErrorsArgs) -> ToolResult:
    report = await deps.catalog.top_errors(args.days, args.limit, as_user=who)
    return ToolResult(report)


async def get_ai_usage(deps: ToolDeps, who: Principal, args: UsageArgs) -> ToolResult:
    rows = await deps.usage.summary(args.days)
    calls = sum(row["calls"] for row in rows)
    hits = sum(row["cacheHits"] for row in rows)
    return ToolResult(
        {
            "days": args.days,
            "calls": calls,
            "costUsd": round(sum(row["costUsd"] for row in rows), 6),
            "savedByCacheUsd": round(sum(row["savedUsd"] for row in rows), 6),
            "cacheHitRate": round(hits / calls, 3) if calls else 0,
            "byFeature": [
                {k: row[k] for k in ("agent", "model", "calls", "costUsd", "avgLatencyMs")}
                for row in rows[:8]
            ],
            "guardrailEvents": await deps.usage.guardrail_counts(args.days),
        }
    )


async def moderate_title(deps: ToolDeps, who: Principal, args: TitleIdArgs) -> ToolResult:
    title = await deps.catalog.title(args.title_id, as_user=who)
    report = await deps.moderation.run(title, requested_by=who.user_id)
    return ToolResult(
        {
            "moderationId": report.id,
            "verdict": report.verdict,
            "issues": [issue.model_dump() for issue in report.issues],
        },
        [title_citation(title)]
        + [
            Citation("guideline", h.chunk_id, f"{h.doc}: {h.heading}")
            for h in report.guidelines[:3]
        ],
    )


async def flag_issue(deps: ToolDeps, who: Principal, args: FlagArgs) -> ToolResult:
    title = await deps.catalog.title(args.title_id, as_user=who)
    flag_id = await deps.moderation.flag(
        args.title_id, args.message, args.severity, requested_by=who.user_id
    )
    return ToolResult({"flagId": flag_id, "status": "recorded"}, [title_citation(title)])


async def propose_metadata(deps: ToolDeps, who: Principal, args: TitleIdArgs) -> ToolResult:
    title = await deps.catalog.title(args.title_id, as_user=who)
    try:
        result = await deps.enrichment.run(title, requested_by=who.user_id)
    except EnrichmentFailedError as error:
        raise ToolError("INVALID_MODEL_OUTPUT", str(error)) from error
    return ToolResult(
        {
            "proposalId": result.id,
            "proposal": result.proposal.model_dump(),
            "checks": result.checks,
        },
        [title_citation(title)],
    )


async def update_title_tags(deps: ToolDeps, who: Principal, args: TagChangeArgs) -> ToolResult:
    title = await deps.catalog.title(args.title_id, as_user=who)
    remove = {tag.strip().lower() for tag in args.remove}
    tags = [tag for tag in title.get("tags") or [] if tag.lower() not in remove]
    for tag in args.add:
        clean = " ".join(tag.lower().split())
        if clean and clean not in tags:
            tags.append(clean)
    updated = await deps.catalog.update_tags(args.title_id, tags, as_user=who)
    return ToolResult(
        {"titleId": updated["id"], "tags": updated.get("tags")}, [title_citation(updated)]
    )


TOOLS: dict[str, ToolSpec] = {
    spec.name: spec
    for spec in [
        ToolSpec(
            "semantic_search",
            "Find published titles by meaning or by name. Returns ids, names and why each matched.",
            SearchArgs,
            semantic_search,
        ),
        ToolSpec("get_title", "Full catalog record of one title by id.", TitleIdArgs, get_title),
        ToolSpec(
            "search_similar_titles",
            "Titles most similar to the given title.",
            SimilarArgs,
            search_similar_titles,
        ),
        ToolSpec(
            "retrieve_guidelines",
            "Search the editorial guidelines (maturity ratings, metadata style, "
            "content standards).",
            GuidelineArgs,
            retrieve_guidelines,
        ),
        ToolSpec(
            "get_title_analytics",
            "Playback statistics for one title per day: starts, completes, errors, "
            "startup time, rebuffering.",
            AnalyticsArgs,
            get_title_analytics,
        ),
        ToolSpec(
            "get_top_errors",
            "The most frequent playback error codes over recent days, with the titles "
            "most affected.",
            TopErrorsArgs,
            get_top_errors,
        ),
        ToolSpec(
            "get_ai_usage",
            "AI model calls, cost, cache savings and guardrail events over recent days.",
            UsageArgs,
            get_ai_usage,
        ),
        ToolSpec(
            "moderate_title",
            "Check a title against the editorial guidelines and store the result.",
            TitleIdArgs,
            moderate_title,
            roles=("editor", "admin"),
        ),
        ToolSpec(
            "flag_issue",
            "Record a problem with a title for the review team.",
            FlagArgs,
            flag_issue,
            roles=("editor", "admin"),
        ),
        ToolSpec(
            "propose_metadata",
            "Generate a metadata proposal (synopsis, genres, moods, tags, rating) for "
            "review. Does not change the title.",
            TitleIdArgs,
            propose_metadata,
            roles=("editor", "admin"),
        ),
        ToolSpec(
            "update_title_tags",
            "Add or remove tags on a title. Asks the user to confirm before anything changes.",
            TagChangeArgs,
            update_title_tags,
            roles=("editor", "admin"),
            writes=True,
        ),
    ]
}

# Each specialist sees only the tools it needs (allow-list, spec 8.5).
AGENT_TOOLS: dict[AgentName, tuple[str, ...]] = {
    "search": ("semantic_search", "get_title", "search_similar_titles"),
    "analytics": ("semantic_search", "get_title_analytics", "get_top_errors", "get_ai_usage"),
    "metadata": (
        "semantic_search",
        "get_title",
        "search_similar_titles",
        "retrieve_guidelines",
        "propose_metadata",
        "update_title_tags",
    ),
    "moderation": (
        "semantic_search",
        "get_title",
        "retrieve_guidelines",
        "moderate_title",
        "flag_issue",
    ),
}


@dataclass(frozen=True)
class ToolOutcome:
    content: str  # JSON text for the model
    ok: bool
    citations: list[Citation]


def error_outcome(code: str, message: str) -> ToolOutcome:
    return ToolOutcome(json.dumps({"error": {"code": code, "message": message}}), False, [])


async def run_tool(
    name: str, raw_args: dict[str, Any], deps: ToolDeps, who: Principal, *, allowed: tuple[str, ...]
) -> ToolOutcome:
    spec = TOOLS.get(name)
    if spec is None or name not in allowed:
        return error_outcome("UNKNOWN_TOOL", f"Tool {name!r} is not available here")
    try:
        args = spec.args.model_validate(raw_args)
    except ValidationError as error:
        problems = "; ".join(
            f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in error.errors()
        )
        return error_outcome("INVALID_ARGUMENTS", problems[:500])
    if spec.roles and not who.has_role(*spec.roles):
        return error_outcome("FORBIDDEN", f"Requires role: {' or '.join(spec.roles)}")
    try:
        result = await asyncio.wait_for(spec.run(deps, who, args), timeout=deps.timeout_sec)
    except TimeoutError:
        return error_outcome("TOOL_TIMEOUT", f"{name} took longer than {deps.timeout_sec:g}s")
    except ToolError as error:
        return error_outcome(error.code, str(error))
    except CatalogRequestError as error:
        return error_outcome(error.code, str(error))
    except CatalogUnavailableError:
        return error_outcome("DEPENDENCY_UNAVAILABLE", "The catalog is not reachable right now")
    except Exception as error:
        log.exception("tool_failed", tool=name)
        return error_outcome("TOOL_FAILED", type(error).__name__)
    return ToolOutcome(json.dumps(result.data, default=str), True, result.citations)
