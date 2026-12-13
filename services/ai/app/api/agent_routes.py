"""Copilot, enrichment, moderation and guideline endpoints (editors and admins).

The copilot streams Server-Sent Events: each event's name is its type (see
app/copilot/service.py) and its data is JSON. With `stream: false` the same run is returned
as one JSON body instead (used by the GraphQL `askCopilot` mutation).
"""

import json
from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID

from fastapi import APIRouter
from sse_starlette.sse import EventSourceResponse

from app.api.routes import ServicesDep
from app.api.schemas import (
    CitationDto,
    ConfirmRequest,
    CopilotAnswer,
    CopilotChatRequest,
    EnrichResponse,
    GuidelineDocDto,
    GuidelinesResponse,
    MessageDto,
    MessagesResponse,
    MetadataProposalDto,
    ModerationIssueDto,
    ModerationResponse,
    PendingAction,
    ThreadDto,
    ThreadsResponse,
    ToolCallDto,
)
from app.auth import CurrentPrincipal, require_role
from app.clients.catalog import CatalogRequestError, CatalogUnavailableError
from app.copilot.service import Event
from app.errors import DomainError
from app.workflows.enrichment import EnrichmentFailedError

agents = APIRouter()


def _sse(events: AsyncIterator[Event]) -> EventSourceResponse:
    async def frames() -> AsyncIterator[dict[str, str]]:
        async for name, data in events:
            yield {"event": name, "data": json.dumps(data, default=str)}

    # ping keeps proxies from closing a quiet connection while a tool runs.
    return EventSourceResponse(frames(), ping=15)


def _pending(value: dict[str, Any] | None) -> list[PendingAction]:
    return [PendingAction.model_validate(action) for action in (value or {}).get("actions", [])]


async def _collect(events: AsyncIterator[Event]) -> CopilotAnswer:
    """Run to the end and summarise the events as one response."""
    result: dict[str, Any] = {
        "thread_id": "", "agent": None, "answer": None, "blocked": False,
        "citations": [], "tool_calls": [], "pending_actions": [],
    }  # fmt: skip
    async for name, data in events:
        match name:
            case "thread":
                result["thread_id"] = data["threadId"]
            case "route":
                result["agent"] = data["agent"]
            case "tool_call":
                result["tool_calls"].append(ToolCallDto(tool=data["tool"], args=data["args"]))
            case "blocked":
                result["blocked"] = True
            case "answer":
                result["answer"] = data["text"]
            case "citations":
                result["citations"] = [CitationDto.model_validate(c) for c in data["items"]]
            case "confirmation_required":
                result["pending_actions"] = _pending(data)
            case "error":
                raise DomainError(data["code"], data["message"], 502)
    return CopilotAnswer.model_validate(result)


async def _title(services: ServicesDep, title_id: UUID, principal: Any) -> dict[str, Any]:
    try:
        return await services.catalog.title(str(title_id), as_user=principal)
    except CatalogRequestError as error:
        if error.status == 404:
            raise DomainError("TITLE_NOT_FOUND", "Title not found", 404) from error
        raise DomainError(error.code, str(error), error.status) from error
    except CatalogUnavailableError as error:
        raise DomainError("DEPENDENCY_UNAVAILABLE", "Catalog unavailable", 503) from error


# ----- copilot ------------------------------------------------------------------------------


@agents.post(
    "/copilot/chat",
    tags=["copilot"],
    response_model=CopilotAnswer,
    responses={200: {"content": {"text/event-stream": {}}, "description": "SSE when stream=true"}},
)
async def copilot_chat(
    body: CopilotChatRequest, services: ServicesDep, principal: CurrentPrincipal
) -> Any:
    """Ask the ops copilot. 503 COPILOT_UNAVAILABLE without a language model."""
    require_role(principal, "editor", "admin")
    message = body.message.strip()
    thread_id = str(body.thread_id) if body.thread_id else None
    thread = await services.copilot.open_thread(principal, thread_id, message)
    events = services.copilot.ask(principal, thread, message)
    return _sse(events) if body.stream else await _collect(events)


@agents.post("/copilot/threads/{thread_id}/confirm", tags=["copilot"], response_model=CopilotAnswer)
async def copilot_confirm(
    thread_id: UUID, body: ConfirmRequest, services: ServicesDep, principal: CurrentPrincipal
) -> Any:
    """Approve or decline the change the copilot is waiting on, then let it finish."""
    require_role(principal, "editor", "admin")
    thread = await services.copilot.confirmable_thread(principal, str(thread_id))
    events = services.copilot.resume(principal, thread, body.approved)
    return _sse(events) if body.stream else await _collect(events)


@agents.get("/copilot/threads", tags=["copilot"], response_model=ThreadsResponse)
async def copilot_threads(services: ServicesDep, principal: CurrentPrincipal) -> ThreadsResponse:
    """The caller's own conversations, newest first."""
    require_role(principal, "editor", "admin")
    rows = await services.copilot.threads(principal)
    return ThreadsResponse(items=[ThreadDto.model_validate(row) for row in rows])


@agents.get(
    "/copilot/threads/{thread_id}/messages", tags=["copilot"], response_model=MessagesResponse
)
async def copilot_messages(
    thread_id: UUID, services: ServicesDep, principal: CurrentPrincipal
) -> MessagesResponse:
    """A conversation's transcript (404 unless it is the caller's)."""
    require_role(principal, "editor", "admin")
    rows = await services.copilot.messages(principal, str(thread_id))
    pending = (
        await services.copilot.pending_confirmation(principal, str(thread_id))
        if services.chat.available
        else None
    )
    return MessagesResponse(
        items=[MessageDto.model_validate(row) for row in rows], pending_actions=_pending(pending)
    )


# ----- enrichment and moderation ------------------------------------------------------------


@agents.post("/enrich/{title_id}", tags=["agents"], response_model=EnrichResponse)
async def enrich(
    title_id: UUID, services: ServicesDep, principal: CurrentPrincipal
) -> EnrichResponse:
    """Generate a metadata proposal for a title (stored for review; the title is unchanged)."""
    require_role(principal, "editor", "admin")
    if not services.chat.available:
        raise DomainError("LLM_UNAVAILABLE", "Enrichment needs a language model", 503)
    title = await _title(services, title_id, principal)
    try:
        result = await services.enrichment.run(title, requested_by=principal.user_id)
    except EnrichmentFailedError as error:
        raise DomainError("INVALID_MODEL_OUTPUT", str(error), 502) from error
    return EnrichResponse(
        id=result.id,
        title_id=result.title_id,
        proposal=MetadataProposalDto.model_validate(result.proposal.model_dump()),
        checks=result.checks,
        citations=result.citations,
    )


@agents.post("/moderate/{title_id}", tags=["agents"], response_model=ModerationResponse)
async def moderate(
    title_id: UUID, services: ServicesDep, principal: CurrentPrincipal
) -> ModerationResponse:
    """Check a title against the guidelines: rules always, plus the model when configured."""
    require_role(principal, "editor", "admin")
    title = await _title(services, title_id, principal)
    report = await services.moderation.run(title, requested_by=principal.user_id)
    return ModerationResponse(
        id=report.id,
        title_id=report.title_id,
        verdict=report.verdict,
        issues=[ModerationIssueDto.model_validate(issue.model_dump()) for issue in report.issues],
        model_checked=report.model_checked,
    )


# ----- guidelines ---------------------------------------------------------------------------


def _doc(name: str, text: str) -> GuidelineDocDto:
    first = text.lstrip().splitlines()[0] if text.strip() else name
    return GuidelineDocDto(name=name, title=first.lstrip("# ").strip(), text=text)


@agents.get("/guidelines", tags=["guidelines"], response_model=GuidelinesResponse)
async def guidelines(services: ServicesDep, _: CurrentPrincipal) -> GuidelinesResponse:
    """The editorial guidelines the agents follow (markdown)."""
    return GuidelinesResponse(
        items=[_doc(n, t) for n, t in services.guidelines.documents().items()]
    )


@agents.get("/guidelines/{name}", tags=["guidelines"], response_model=GuidelineDocDto)
async def guideline(name: str, services: ServicesDep, _: CurrentPrincipal) -> GuidelineDocDto:
    documents = services.guidelines.documents()
    if name not in documents:
        raise DomainError("GUIDELINE_NOT_FOUND", "No such guideline document", 404)
    return _doc(name, documents[name])
