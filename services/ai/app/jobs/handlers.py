"""What the AI service does with each job from the ai-jobs queue.

- TitleEnrichmentRequested.v1 -> the enrichment workflow -> TitleEnriched.v1
- TitleModerationRequested.v1 -> moderation of the latest proposal -> TitleModerated.v1
- TitlePublished.v1           -> embed the title for search right away

Results go back to the workflow service through EventBridge, which hands them to Camunda.
Handling is idempotent: ai.processed_event remembers handled event ids, and a result's id is
derived from its request's id, so a repeat is recognised downstream too.
"""

import re
from typing import Any

import structlog
from psycopg_pool import AsyncConnectionPool

from app.auth import SERVICE_PRINCIPAL, Principal
from app.clients.catalog import CatalogClient
from app.jobs.events import (
    EnrichmentRequested,
    Envelope,
    ModerationFlag,
    ModerationRequested,
    ProposalData,
    TitleEnriched,
    TitleModerated,
    TitlePublished,
    result_event,
)
from app.jobs.publisher import EventPublisher
from app.llm.chat import Chat
from app.rag.backfill import Backfiller
from app.workflows.enrichment import GENERATE_PROMPT, EnrichmentResult, EnrichmentWorkflow
from app.workflows.moderation import PROMPT as MODERATION_PROMPT
from app.workflows.moderation import Issue, ModerationWorkflow

log = structlog.get_logger(__name__)

# Jobs read draft titles, which only editors may see. This principal never writes: the
# proposal goes to an editor through the workflow, and the editor's approval publishes it.
JOBS_PRINCIPAL = Principal(user_id="service:ai-jobs", username="ai-jobs", roles=("editor",))

SEVERITY_TO_FLAG = {"REVIEW": "MEDIUM", "BLOCK": "HIGH"}
HANDLED = {"TitleEnrichmentRequested.v1", "TitleModerationRequested.v1", "TitlePublished.v1"}


def flag_code(rule: str) -> str:
    """'pii_email' -> 'PII_EMAIL': the contract wants upper-case codes."""
    code = re.sub(r"[^A-Z0-9]+", "_", rule.upper()).strip("_") or "RULE"
    return code if code[0].isalpha() else f"RULE_{code}"


def flags_from(issues: list[Issue]) -> list[ModerationFlag]:
    return [
        ModerationFlag(
            code=flag_code(issue.rule),
            severity=SEVERITY_TO_FLAG[issue.severity],  # type: ignore[arg-type]
            message=issue.message,
        )
        for issue in issues
    ]


def result_of(issues: list[Issue]) -> str:
    """The workflow's moderation result. BLOCKED rejects the title with no person involved, so
    only the deterministic rules (unsafe content, PII, text aimed at AI systems) may cause it.
    A BLOCK the model raises stays a HIGH flag, and an editor decides: a small model also
    reports violations that are not there, and a good title must not vanish because of one."""
    if any(issue.source == "rules" and issue.severity == "BLOCK" for issue in issues):
        return "BLOCKED"
    return "NEEDS_ATTENTION" if issues else "OK"


def confidence_of(checks: dict[str, Any]) -> float:
    """A rough score for the editor, from the workflow's own checks (not a model probability):
    facts confirmed by the self-check, no rating-rule flags, valid on the first try."""
    score = {True: 0.9, None: 0.6, False: 0.3}.get(checks.get("factsSupported"), 0.6)
    if checks.get("ruleFlags"):
        score -= 0.2
    if checks.get("attempts", 1) > 1:
        score -= 0.1
    return round(max(0.0, min(1.0, score)), 2)


def proposal_data(result: EnrichmentResult) -> ProposalData:
    proposal = result.proposal
    return ProposalData(
        synopsis=proposal.synopsis,
        shortSynopsis=proposal.short_synopsis,
        genres=proposal.genres,
        moods=proposal.moods,
        tags=proposal.tags,
        maturityRating=proposal.maturity_rating,
    )


class AiJobHandlers:
    def __init__(
        self,
        pool: AsyncConnectionPool,
        catalog: CatalogClient,
        chat: Chat,
        enrichment: EnrichmentWorkflow,
        moderation: ModerationWorkflow,
        backfill: Backfiller,
        publisher: EventPublisher,
    ) -> None:
        self._pool = pool
        self._catalog = catalog
        self._chat = chat
        self._enrichment = enrichment
        self._moderation = moderation
        self._backfill = backfill
        self._publisher = publisher

    async def handle(self, event: Envelope) -> str:
        """Returns what happened: done, duplicate or ignored. Raises to have SQS retry."""
        if event.key not in HANDLED:
            log.warning("ai_job_ignored", type=event.key)
            return "ignored"
        if await self._seen(event):
            log.info("ai_job_duplicate", event_id=str(event.id), type=event.key)
            return "duplicate"
        match event.type:
            case "TitleEnrichmentRequested":
                await self._enrich(event)
            case "TitleModerationRequested":
                await self._moderate(event)
            case _:
                await self._reembed(event)
        await self._remember(event)
        return "done"

    async def _enrich(self, event: Envelope) -> None:
        job = EnrichmentRequested.model_validate(event.data)
        models = self._chat.require()  # without a model this fails, SQS retries, then the DLQ
        title = await self._catalog.title(str(job.titleId), as_user=JOBS_PRINCIPAL)
        result = await self._enrichment.run(
            title,
            requested_by=f"workflow:{job.processInstanceKey}",
            reviewer_notes=job.reviewerNotes,
        )
        enriched = TitleEnriched(
            jobId=job.jobId,
            titleId=job.titleId,
            processInstanceKey=job.processInstanceKey,
            proposal=proposal_data(result),
            model=models.model_id("large"),
            promptVersion=GENERATE_PROMPT.id,
            confidence=confidence_of(result.checks),
        )
        await self._publisher.publish(result_event("TitleEnriched", enriched, caused_by=event))
        log.info(
            "ai_job_enriched",
            title_id=str(job.titleId),
            attempt=job.attempt,
            confidence=enriched.confidence,
        )

    async def _moderate(self, event: Envelope) -> None:
        job = ModerationRequested.model_validate(event.data)
        title = await self._catalog.title(str(job.titleId), as_user=JOBS_PRINCIPAL)
        report = await self._moderation.run(
            await self._with_latest_proposal(title),
            requested_by=f"workflow:{job.processInstanceKey}",
        )
        model = self._chat.require().model_id("large") if report.model_checked else "rules-only"
        moderated = TitleModerated(
            jobId=job.jobId,
            titleId=job.titleId,
            processInstanceKey=job.processInstanceKey,
            result=result_of(report.issues),  # type: ignore[arg-type]
            flags=flags_from(report.issues),
            model=model,
            promptVersion=MODERATION_PROMPT.id if report.model_checked else "rules",
        )
        await self._publisher.publish(result_event("TitleModerated", moderated, caused_by=event))
        log.info("ai_job_moderated", title_id=str(job.titleId), result=moderated.result)

    async def _reembed(self, event: Envelope) -> None:
        published = TitlePublished.model_validate(event.data)
        title = await self._catalog.title(str(published.titleId), as_user=SERVICE_PRINCIPAL)
        embedded = await self._backfill.embed_title(title)
        log.info("ai_job_reembedded", title_id=str(published.titleId), embedded=embedded)

    async def _with_latest_proposal(self, title: dict[str, Any]) -> dict[str, Any]:
        """Moderate what the editor will be asked to approve: the newest proposal on the title."""
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "SELECT proposal FROM ai.metadata_proposal WHERE title_id = %s "
                    "ORDER BY created_at DESC LIMIT 1",
                    (title["id"],),
                )
            ).fetchone()
        if row is None:
            return title
        proposal: dict[str, Any] = row[0]
        return {
            **title,
            "synopsis": proposal["synopsis"],
            "shortSynopsis": proposal["short_synopsis"],
            "genres": proposal["genres"],
            "moods": proposal["moods"],
            "tags": proposal["tags"],
            "maturityRating": proposal["maturity_rating"],
        }

    async def _seen(self, event: Envelope) -> bool:
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "SELECT 1 FROM ai.processed_event WHERE event_id = %s", (event.id,)
                )
            ).fetchone()
        return row is not None

    async def _remember(self, event: Envelope) -> None:
        async with self._pool.connection() as connection:
            await connection.execute(
                "INSERT INTO ai.processed_event (event_id, event_type) VALUES (%s, %s) "
                "ON CONFLICT DO NOTHING",
                (event.id, event.key),
            )

    async def prune(self, days: int = 14) -> None:
        async with self._pool.connection() as connection:
            await connection.execute(
                "DELETE FROM ai.processed_event "
                "WHERE processed_at < now() - make_interval(days => %s)",
                (days,),
            )
