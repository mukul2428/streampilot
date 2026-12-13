"""ai-jobs: enrichment and moderation for the content-approval workflow, and re-embedding on
publish. Runs against real Postgres with a scripted model; the catalog is mocked with respx.

Every event the service publishes is validated against the JSON Schemas in packages/contracts,
the same schemas the Node services validate with, so the two sides cannot drift apart."""

import json
from collections.abc import AsyncIterator
from copy import deepcopy
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
import respx
from jsonschema import Draft202012Validator, FormatChecker

from app.jobs.consumer import SqsJobConsumer
from app.jobs.events import Envelope, envelope_from_body
from app.jobs.handlers import JOBS_PRINCIPAL, confidence_of, flag_code, result_of
from app.jobs.publisher import InMemoryPublisher
from app.main import create_app
from app.services import Services
from app.workflows.moderation import Issue
from tests.support import (
    CATALOG,
    NIGHT_HEIST,
    SECRET,
    FakeCatalog,
    ScriptedChatModel,
    make_settings,
    ops_reply,
    scripted_models,
)

CONTRACTS = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "src" / "events"
DRAFT = {**deepcopy(NIGHT_HEIST), "id": "00000000-0000-4000-8000-000000000099", "status": "DRAFT"}
DRAFT["slug"] = "night-heist-draft"
PROCESS = "2251799813685334"


def schema_validator(name: str) -> Draft202012Validator:
    schema = json.loads((CONTRACTS / name).read_text())
    return Draft202012Validator(schema, format_checker=FormatChecker())


def assert_valid_event(event: dict[str, Any]) -> None:
    """Envelope and payload, exactly as packages/contracts checks them in Node."""
    schema_validator("envelope.schema.json").validate(event)
    schema_validator(f"schemas/{event['type']}.v{event['version']}.json").validate(event["data"])


def request(event_type: str, data: dict[str, Any], **extra: Any) -> Envelope:
    return Envelope.model_validate(
        {
            "id": str(uuid4()),
            "type": event_type,
            "version": 1,
            "source": "streampilot.workflow",
            "time": "2026-12-13T10:00:00Z",
            "correlationId": data.get("titleId"),
            "data": data,
            **extra,
        }
    )


# ----- pure helpers --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("rule", "code"),
    [("pii_email", "PII_EMAIL"), ("maturity-mismatch", "MATURITY_MISMATCH"), ("1st", "RULE_1ST")],
)
def test_flag_codes_match_the_contract(rule: str, code: str) -> None:
    assert flag_code(rule) == code


def test_confidence_comes_from_the_checks() -> None:
    assert confidence_of({"factsSupported": True, "attempts": 1, "ruleFlags": []}) == 0.9
    assert confidence_of({"factsSupported": None, "attempts": 2, "ruleFlags": ["x"]}) == 0.3
    assert confidence_of({"factsSupported": False, "attempts": 2, "ruleFlags": ["x"]}) == 0.0


def issue(source: str, severity: str) -> Issue:
    return Issue.model_validate(
        {"source": source, "rule": "r", "severity": severity, "message": "m"}
    )


def test_only_the_rules_can_reject_a_title_without_an_editor() -> None:
    assert result_of([]) == "OK"
    assert result_of([issue("rules", "REVIEW")]) == "NEEDS_ATTENTION"
    assert result_of([issue("rules", "BLOCK")]) == "BLOCKED"
    # A small model also reports violations that are not there: an editor decides.
    assert result_of([issue("model", "BLOCK")]) == "NEEDS_ATTENTION"
    assert result_of([issue("model", "BLOCK"), issue("rules", "BLOCK")]) == "BLOCKED"


def test_envelopes_arrive_wrapped_by_eventbridge_or_bare() -> None:
    envelope = {
        "id": str(uuid4()),
        "type": "TitlePublished",
        "version": 1,
        "source": "streampilot.catalog",
        "time": "2026-12-13T10:00:00Z",
        "data": {"titleId": DRAFT["id"]},
    }
    wrapped = {"detail-type": "TitlePublished.v1", "detail": envelope}
    assert envelope_from_body(json.dumps(wrapped)).key == "TitlePublished.v1"
    assert envelope_from_body(json.dumps(envelope)).id == envelope_from_body(json.dumps(wrapped)).id


# ----- with the service ----------------------------------------------------------------------


@pytest.fixture(scope="module")
def catalog() -> FakeCatalog:
    fake = FakeCatalog()
    fake.titles.append(DRAFT)
    return fake


@pytest.fixture(scope="module")
async def services(database_url: str, catalog: FakeCatalog) -> AsyncIterator[Services]:
    settings = make_settings(
        database_url=database_url,
        redis_url="redis://localhost:6379/0",
        internal_token_secret=SECRET,
        catalog_url=CATALOG,
        embedding_provider="fake",
        embedding_dimensions=64,
        semantic_cache_ttl_sec=0,
    )
    app = create_app(settings, models=scripted_models(ops_reply), publisher=InMemoryPublisher())
    with respx.mock(base_url=CATALOG, assert_all_called=False) as mock:
        mock.route().mock(side_effect=catalog.handler)
        async with app.router.lifespan_context(app):
            services: Services = app.state.services
            await services.guidelines.sync()
            yield services


def published(services: Services) -> InMemoryPublisher:
    publisher = services.jobs._publisher
    assert isinstance(publisher, InMemoryPublisher)
    return publisher


async def test_enrichment_job_answers_with_a_valid_event(services: Services) -> None:
    job_id = str(uuid4())
    event = request(
        "TitleEnrichmentRequested",
        {
            "jobId": job_id,
            "titleId": DRAFT["id"],
            "processInstanceKey": PROCESS,
            "attempt": 2,
            "reviewerNotes": "Mention the blackout.",
        },
    )
    assert await services.jobs.handle(event) == "done"

    [enriched] = published(services).of_type("TitleEnriched")
    assert_valid_event(enriched)
    assert enriched["correlationId"] == DRAFT["id"]
    assert enriched["data"]["jobId"] == job_id
    assert enriched["data"]["processInstanceKey"] == PROCESS
    assert enriched["data"]["promptVersion"] == "metadata.v2"
    assert enriched["data"]["model"] == "scripted-large"
    assert enriched["data"]["proposal"]["genres"] == ["Thriller", "Crime"]

    # The reviewer's notes reached the model.
    model = services.chat.models.large  # type: ignore[union-attr]
    assert isinstance(model, ScriptedChatModel)
    assert any("Mention the blackout." in str(call[-1].content) for call in model.calls)

    # Delivered twice (SQS is at least once): handled once.
    assert await services.jobs.handle(event) == "duplicate"
    assert len(published(services).of_type("TitleEnriched")) == 1


async def test_moderation_job_checks_the_latest_proposal(services: Services) -> None:
    event = request(
        "TitleModerationRequested",
        {"jobId": str(uuid4()), "titleId": DRAFT["id"], "processInstanceKey": PROCESS},
    )
    assert await services.jobs.handle(event) == "done"
    [moderated] = published(services).of_type("TitleModerated")
    assert_valid_event(moderated)
    # The scripted moderator reports one REVIEW issue ("spoiler").
    assert moderated["data"]["result"] == "NEEDS_ATTENTION"
    assert {"code": "SPOILER", "severity": "MEDIUM", "message": "Reveals the ending."} in moderated[
        "data"
    ]["flags"]
    assert moderated["data"]["promptVersion"] == "moderation.v1"

    # The result id is derived from the request id: a re-run produces the same id.
    async with services.pool.connection() as connection:
        await connection.execute("DELETE FROM ai.processed_event WHERE event_id = %s", (event.id,))
    await services.jobs.handle(event)
    first, second = published(services).of_type("TitleModerated")
    assert first["id"] == second["id"]


async def test_published_titles_are_embedded_right_away(
    services: Services, catalog: FakeCatalog
) -> None:
    title_id = NIGHT_HEIST["id"]
    async with services.pool.connection() as connection:
        await connection.execute(
            "DELETE FROM vectors.title_embedding WHERE title_id = %s", (title_id,)
        )
    event = request(
        "TitlePublished",
        {
            "titleId": title_id,
            "slug": NIGHT_HEIST["slug"],
            "publishedAt": "2026-12-13T10:00:00Z",
            "publishedBy": "editor-1",
        },
        source="streampilot.catalog",
    )
    assert await services.jobs.handle(event) == "done"
    assert await services.store.content_hashes([title_id])
    # A draft is not searchable, so nothing is embedded for it.
    assert not await services.backfill.embed_title(DRAFT)


async def test_unknown_events_are_ignored(services: Services) -> None:
    event = request("TitleUploaded", {"titleId": DRAFT["id"]})
    assert await services.jobs.handle(event) == "ignored"


async def test_jobs_read_drafts_as_an_editor(services: Services, catalog: FakeCatalog) -> None:
    assert JOBS_PRINCIPAL.roles == ("editor",)
    assert catalog.tokens  # every catalog call carried a signed internal token


class FakeSqs:
    def __init__(self, messages: list[dict[str, Any]]) -> None:
        self.messages = messages
        self.deleted: list[str] = []

    def receive_message(self, **_: Any) -> dict[str, Any]:
        messages, self.messages = self.messages, []
        return {"Messages": messages}

    def delete_message(self, *, QueueUrl: str, ReceiptHandle: str) -> None:  # noqa: N803
        self.deleted.append(ReceiptHandle)


async def test_consumer_deletes_only_completed_messages(services: Services) -> None:
    ok = request("TitleUploaded", {"titleId": DRAFT["id"]})  # ignored, but completed
    failing = request(
        "TitleModerationRequested",
        {"jobId": str(uuid4()), "titleId": str(uuid4()), "processInstanceKey": PROCESS},
    )  # unknown title: the catalog answers 404, so the job fails
    sqs = FakeSqs(
        [
            {
                "ReceiptHandle": "ok",
                "Body": json.dumps({"detail": json.loads(ok.model_dump_json())}),
            },
            {"ReceiptHandle": "failing", "Body": failing.model_dump_json()},
            {"ReceiptHandle": "garbage", "Body": "not json"},
        ]
    )
    consumer = SqsJobConsumer("http://sqs.test/ai-jobs", services.jobs, sqs)
    assert await consumer.poll_once() == 1
    assert sqs.deleted == ["ok"]
