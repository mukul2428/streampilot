"""The domain events the AI service reads and writes, mirroring packages/contracts.

The JSON Schemas in packages/contracts are the source of truth; these models repeat the parts
the AI service uses, and tests/test_jobs.py validates what we publish against those schemas.
"""

import json
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID, uuid5

from pydantic import BaseModel, ConfigDict, Field

SOURCE = "streampilot.ai"
# Namespace for result event ids: uuid5(namespace, "<request id>:<type>") is the same every time
# a request is handled, so a duplicate result is recognised downstream (Camunda message id).
RESULT_ID_NAMESPACE = UUID("6c4f5a52-9e1b-4c0e-8f3a-5a1e2d7b9c10")

Rating = Literal["U", "UA7", "UA13", "UA16", "A"]


class Envelope(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: UUID
    type: str
    version: int = Field(ge=1)
    source: str
    time: datetime
    correlationId: str | None = None  # noqa: N815 (contract field name)
    traceparent: str | None = None  # W3C trace context of the request that published it
    data: dict[str, Any]

    @property
    def key(self) -> str:
        """ "TitlePublished.v1": also the EventBridge detail-type."""
        return f"{self.type}.v{self.version}"


def envelope_from_body(body: str) -> Envelope:
    """An SQS body from an EventBridge rule wraps the envelope in `detail`; accept both."""
    parsed = json.loads(body)
    if isinstance(parsed, dict) and isinstance(parsed.get("detail"), dict):
        parsed = parsed["detail"]
    return Envelope.model_validate(parsed)


class _Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EnrichmentRequested(_Contract):
    jobId: UUID  # noqa: N815
    titleId: UUID  # noqa: N815
    processInstanceKey: str = Field(min_length=1)  # noqa: N815
    attempt: int = Field(ge=1, le=3)
    reviewerNotes: str | None = Field(default=None, max_length=4000)  # noqa: N815


class ModerationRequested(_Contract):
    jobId: UUID  # noqa: N815
    titleId: UUID  # noqa: N815
    processInstanceKey: str = Field(min_length=1)  # noqa: N815


class TitlePublished(_Contract):
    titleId: UUID  # noqa: N815
    slug: str
    publishedAt: datetime  # noqa: N815
    publishedBy: str  # noqa: N815


class ProposalData(_Contract):
    synopsis: str = Field(min_length=1, max_length=2000)
    shortSynopsis: str = Field(min_length=1, max_length=300)  # noqa: N815
    genres: list[str] = Field(max_length=5)
    moods: list[str] = Field(max_length=5)
    tags: list[str] = Field(max_length=20)
    maturityRating: Rating  # noqa: N815


class TitleEnriched(_Contract):
    jobId: UUID  # noqa: N815
    titleId: UUID  # noqa: N815
    processInstanceKey: str = Field(min_length=1)  # noqa: N815
    proposal: ProposalData
    model: str = Field(min_length=1)
    promptVersion: str = Field(min_length=1)  # noqa: N815
    confidence: float = Field(ge=0, le=1)


class ModerationFlag(_Contract):
    code: str = Field(pattern=r"^[A-Z][A-Z0-9_]*$")
    severity: Literal["LOW", "MEDIUM", "HIGH"]
    message: str = Field(min_length=1)
    field: str | None = None


class TitleModerated(_Contract):
    jobId: UUID  # noqa: N815
    titleId: UUID  # noqa: N815
    processInstanceKey: str = Field(min_length=1)  # noqa: N815
    result: Literal["OK", "NEEDS_ATTENTION", "BLOCKED"]
    flags: list[ModerationFlag]
    model: str = Field(min_length=1)
    promptVersion: str = Field(min_length=1)  # noqa: N815


def result_event(
    event_type: Literal["TitleEnriched", "TitleModerated"],
    data: TitleEnriched | TitleModerated,
    *,
    caused_by: Envelope,
) -> dict[str, Any]:
    """The envelope for a job's result. Its id is derived from the request's id."""
    event: dict[str, Any] = {
        "id": str(uuid5(RESULT_ID_NAMESPACE, f"{caused_by.id}:{event_type}")),
        "type": event_type,
        "version": 1,
        "source": SOURCE,
        "time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "data": data.model_dump(mode="json", exclude_none=True),
    }
    correlation = caused_by.correlationId or str(data.titleId)
    event["correlationId"] = correlation
    return event
