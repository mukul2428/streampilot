"""Request and response bodies. JSON uses camelCase, like the Node services."""

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from app.rag.fusion import MatchSource


class ApiModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class SemanticSearchRequest(ApiModel):
    query: str = Field(min_length=1, max_length=200, examples=["dark heist thriller in space"])
    limit: int = Field(default=10, ge=1, le=20)


class SearchHitDto(ApiModel):
    title_id: str
    score: float = Field(description="Reciprocal Rank Fusion score; only the order matters")
    matched_by: list[MatchSource]
    why: str = Field(description="One short reason this title fits the search")


class SemanticSearchResponse(ApiModel):
    items: list[SearchHitDto]
    model: str = Field(description="The embedding model, as provider:model")


class SimilarHitDto(ApiModel):
    title_id: str
    score: float = Field(description="Cosine similarity, 1 = identical")


class SimilarResponse(ApiModel):
    items: list[SimilarHitDto]


class BackfillResponse(ApiModel):
    seen: int
    embedded: int
    unchanged: int
    removed: int


class UsageRow(ApiModel):
    agent: str
    operation: str
    provider: str
    model: str
    calls: int
    input_tokens: int
    output_tokens: int
    cost_usd: float
    cache_hits: int = Field(description="Answers served from the semantic cache")
    saved_usd: float = Field(description="What the cached answers would have cost")
    avg_latency_ms: int


class GuardrailCount(ApiModel):
    stage: Literal["input", "output", "tool"]
    rule: str
    action: Literal["blocked", "redacted", "flagged"]
    events: int


class UsageResponse(ApiModel):
    days: int
    total_cost_usd: float
    total_saved_usd: float
    cache_hit_rate: float = Field(description="Share of model calls answered from the cache")
    rows: list[UsageRow]
    guardrails: list[GuardrailCount]


class ReadyResponse(ApiModel):
    status: Literal["ok"]
    embedding_model: str
    embedded_titles: int


# ----- copilot ------------------------------------------------------------------------------


class CopilotChatRequest(ApiModel):
    thread_id: UUID | None = Field(default=None, description="Continue this conversation")
    message: str = Field(min_length=1, max_length=4000)
    stream: bool = Field(default=True, description="Server-sent events, or one JSON answer")


class ConfirmRequest(ApiModel):
    approved: bool
    stream: bool = True


class CitationDto(ApiModel):
    kind: Literal["title", "guideline"]
    id: str
    label: str


class ToolCallDto(ApiModel):
    tool: str
    args: dict[str, Any]


class PendingAction(ApiModel):
    tool_call_id: str
    tool: str
    args: dict[str, Any]


class CopilotAnswer(ApiModel):
    """The whole run as one response (stream=false)."""

    thread_id: str
    agent: str | None
    answer: str | None = Field(description="Null while a change waits for confirmation")
    blocked: bool
    citations: list[CitationDto]
    tool_calls: list[ToolCallDto]
    pending_actions: list[PendingAction] = Field(
        description="Changes waiting for the user to confirm (POST .../confirm)"
    )


class ThreadDto(ApiModel):
    id: str
    title: str
    created_at: datetime
    updated_at: datetime


class ThreadsResponse(ApiModel):
    items: list[ThreadDto]


class MessageDto(ApiModel):
    id: str
    role: Literal["user", "assistant"]
    content: str
    tool_calls: list[ToolCallDto]
    citations: list[CitationDto]
    created_at: datetime


class MessagesResponse(ApiModel):
    items: list[MessageDto]
    pending_actions: list[PendingAction]


# ----- enrichment and moderation ------------------------------------------------------------


class MetadataProposalDto(ApiModel):
    synopsis: str
    short_synopsis: str
    genres: list[str]
    moods: list[str]
    tags: list[str]
    maturity_rating: Literal["U", "UA7", "UA13", "UA16", "A"]
    rating_rule: str
    note: str


class EnrichResponse(ApiModel):
    id: str
    title_id: str
    proposal: MetadataProposalDto
    checks: dict[str, Any] = Field(description="Schema, rule and self-check results")
    citations: list[str] = Field(description="Guideline chunk ids the proposal was based on")


class ModerationIssueDto(ApiModel):
    source: Literal["rules", "model"]
    rule: str
    severity: Literal["REVIEW", "BLOCK"]
    message: str
    citation: str | None


class ModerationResponse(ApiModel):
    id: str
    title_id: str
    verdict: Literal["PASS", "REVIEW", "BLOCK"]
    issues: list[ModerationIssueDto]
    model_checked: bool = Field(description="False when only the deterministic rules ran")


# ----- guidelines ---------------------------------------------------------------------------


class GuidelineDocDto(ApiModel):
    name: str
    title: str
    text: str


class GuidelinesResponse(ApiModel):
    items: list[GuidelineDocDto]
