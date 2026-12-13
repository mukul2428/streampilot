"""HTTP endpoints. Every route except health requires the internal token from the BFF."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request

from app.api.schemas import (
    BackfillResponse,
    GuardrailCount,
    ReadyResponse,
    SearchHitDto,
    SemanticSearchRequest,
    SemanticSearchResponse,
    SimilarHitDto,
    SimilarResponse,
    UsageResponse,
    UsageRow,
)
from app.auth import CurrentPrincipal, require_role
from app.errors import DomainError
from app.services import Services


def get_services(request: Request) -> Services:
    services: Services = request.app.state.services
    return services


ServicesDep = Annotated[Services, Depends(get_services)]

health = APIRouter(prefix="/health", tags=["health"])
api = APIRouter()


@health.get("/live")
async def live() -> dict[str, str]:
    """The process is up."""
    return {"status": "ok"}


@health.get("/ready", response_model=ReadyResponse)
async def ready(services: ServicesDep) -> ReadyResponse:
    """The database answers. Also reports how many titles are embedded with the current model."""
    try:
        count = await services.store.count(model=services.embedder.model_id)
    except Exception as error:
        raise DomainError("DEPENDENCY_UNAVAILABLE", "Database unavailable", 503) from error
    return ReadyResponse(
        status="ok", embedding_model=services.embedder.model_id, embedded_titles=count
    )


@api.post("/search/semantic", response_model=SemanticSearchResponse, tags=["search"])
async def semantic_search(
    body: SemanticSearchRequest, services: ServicesDep, _: CurrentPrincipal
) -> SemanticSearchResponse:
    """Hybrid search over published movies and series: vector + full-text, merged with RRF."""
    hits = await services.search.search(body.query.strip(), limit=body.limit)
    return SemanticSearchResponse(
        items=[
            SearchHitDto(
                title_id=hit.title_id,
                score=round(hit.score, 6),
                matched_by=hit.matched_by,
                why=hit.why,
            )
            for hit in hits
        ],
        model=services.embedder.model_id,
    )


@api.get("/titles/{title_id}/similar", response_model=SimilarResponse, tags=["search"])
async def similar_titles(
    title_id: UUID,
    services: ServicesDep,
    _: CurrentPrincipal,
    limit: Annotated[int, Query(ge=1, le=20)] = 10,
) -> SimilarResponse:
    """Titles closest to this one. Empty for a title that is not embedded (e.g. an episode)."""
    hits = await services.search.similar(str(title_id), limit=limit)
    return SimilarResponse(
        items=[SimilarHitDto(title_id=hit.title_id, score=round(hit.score, 6)) for hit in hits]
    )


@api.post("/embed/backfill", response_model=BackfillResponse, tags=["admin"])
async def backfill(services: ServicesDep, principal: CurrentPrincipal) -> BackfillResponse:
    """Embed new and changed published titles now (admins only). 409 if one is running."""
    require_role(principal, "admin")
    report = await services.backfill.run()
    return BackfillResponse(
        seen=report.seen,
        embedded=report.embedded,
        unchanged=report.unchanged,
        removed=report.removed,
    )


@api.get("/usage", response_model=UsageResponse, tags=["admin"])
async def usage(
    services: ServicesDep,
    principal: CurrentPrincipal,
    days: Annotated[int, Query(ge=1, le=90)] = 7,
) -> UsageResponse:
    """Model calls, tokens, cost, semantic-cache savings and guardrail triggers
    (editors and admins)."""
    require_role(principal, "editor", "admin")
    rows = [UsageRow.model_validate(row) for row in await services.usage.summary(days)]
    calls = sum(row.calls for row in rows)
    return UsageResponse(
        days=days,
        total_cost_usd=round(sum(row.cost_usd for row in rows), 6),
        total_saved_usd=round(sum(row.saved_usd for row in rows), 6),
        cache_hit_rate=round(sum(row.cache_hits for row in rows) / calls, 4) if calls else 0.0,
        rows=rows,
        guardrails=[
            GuardrailCount.model_validate(row)
            for row in await services.usage.guardrail_counts(days)
        ],
    )
