"""Request and response bodies. JSON uses camelCase, like the Node services."""

from typing import Literal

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
    avg_latency_ms: int


class UsageResponse(ApiModel):
    days: int
    total_cost_usd: float
    rows: list[UsageRow]


class ReadyResponse(ApiModel):
    status: Literal["ok"]
    embedding_model: str
    embedded_titles: int
