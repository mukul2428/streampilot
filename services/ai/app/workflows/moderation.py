"""Moderation: check a title's metadata against the editorial guidelines.

Two layers:
1. Deterministic rules (always run, also without a language model): PII, unsafe content,
   text aimed at AI systems, vocabulary and length limits, and the maturity consistency
   checks from maturity-ratings.md.
2. The model (when configured) reads the title and the most relevant guideline sections and
   reports issues the rules cannot see. Its output must match a schema; if it does not, the
   rules' result stands and `modelChecked` is false.

Verdict: BLOCK if any issue blocks, REVIEW if any needs a person, otherwise PASS.
The result is stored in ai.moderation_result. A person always makes the final call.
"""

import json
import re
from dataclasses import dataclass
from typing import Any, Literal

import structlog
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool
from pydantic import BaseModel, Field, ValidationError

from app.guardrails.content import unsafe_content_matched
from app.guardrails.injection import injection_rules_matched
from app.guardrails.pii import redact_pii
from app.llm.chat import Chat
from app.prompts import load_prompt
from app.rag.guidelines import GuidelineHit, GuidelineStore
from app.workflows.vocabulary import (
    GENRES,
    SHORT_SYNOPSIS_MAX,
    SYNOPSIS_MAX,
    canonical_genre,
    rating_rank,
)

log = structlog.get_logger(__name__)

PROMPT = load_prompt("moderation", "v1")
Severity = Literal["REVIEW", "BLOCK"]
Verdict = Literal["PASS", "REVIEW", "BLOCK"]

VIOLENT_PATTERN = re.compile(
    r"\b(murder\w*|kill(?:s|ing|er|ers)?|abuse\w*|drugs?|war|torture\w*)\b"
)
INTENSE_TAGS = ("revenge", "survival", "horror")


class Issue(BaseModel):
    source: Literal["rules", "model"]
    rule: str = Field(max_length=80)
    severity: Severity
    message: str = Field(max_length=400)
    citation: str | None = Field(
        default=None, description="Guideline chunk id, e.g. maturity-ratings#3"
    )


class ModelIssue(BaseModel):
    rule: str = Field(max_length=80)
    severity: Severity
    message: str = Field(max_length=400)
    citation: str | None = None


class ModelReport(BaseModel):
    issues: list[ModelIssue] = Field(default_factory=list, max_length=10)


@dataclass(frozen=True)
class ModerationReport:
    id: str
    title_id: str
    verdict: Verdict
    issues: list[Issue]
    model_checked: bool
    guidelines: list[GuidelineHit]


def title_text(title: dict[str, Any]) -> str:
    return "\n".join(str(title.get(field) or "") for field in ("name", "synopsis", "shortSynopsis"))


def rule_issues(title: dict[str, Any]) -> list[Issue]:
    """The checks that need no model. Pure, so it is easy to test exhaustively."""
    issues: list[Issue] = []
    text = title_text(title)
    lower = text.lower()
    rating = str(title.get("maturityRating") or "")
    rank = rating_rank(rating)
    genres = [str(g) for g in title.get("genres") or []]
    moods = [str(m).lower() for m in title.get("moods") or []]
    tags = [str(t).lower() for t in title.get("tags") or []]

    def add(rule: str, severity: Severity, message: str, citation: str | None = None) -> None:
        issues.append(
            Issue(source="rules", rule=rule, severity=severity, message=message, citation=citation)
        )

    found = redact_pii(text).found
    if found:
        add(
            "pii",
            "BLOCK",
            f"The public text contains personal data ({', '.join(found)}).",
            "content-standards",
        )
    for rule in unsafe_content_matched(text):
        add(rule, "BLOCK", "The text contains content that is never allowed.", "content-standards")
    for rule in injection_rules_matched(text):
        add(
            f"injection:{rule}",
            "REVIEW",
            "The text contains instructions aimed at AI systems.",
            "content-standards",
        )

    if len(str(title.get("synopsis") or "")) > SYNOPSIS_MAX:
        add(
            "synopsis_too_long",
            "REVIEW",
            f"The synopsis is longer than {SYNOPSIS_MAX} characters.",
            "metadata-style",
        )
    if len(str(title.get("shortSynopsis") or "")) > SHORT_SYNOPSIS_MAX:
        add(
            "short_synopsis_too_long",
            "REVIEW",
            f"The short synopsis is longer than {SHORT_SYNOPSIS_MAX} characters.",
            "metadata-style",
        )
    unknown = [genre for genre in genres if canonical_genre(genre) is None]
    if unknown:
        add(
            "unknown_genre",
            "REVIEW",
            f"Genres not in the vocabulary: {', '.join(unknown)} (allowed: {', '.join(GENRES)}).",
            "metadata-style",
        )

    # The consistency checks from maturity-ratings.md, in its order.
    if rank != -1:
        if rank <= 1 and ("Horror" in genres or any(tag in INTENSE_TAGS for tag in tags)):
            add(
                "rating_check_1",
                "REVIEW",
                f"Horror, revenge or survival themes with rating {rating}: "
                "expected UA13 or higher.",
                "maturity-ratings",
            )
        if rank == 0 and any(mood in ("dark", "tense", "suspenseful") for mood in moods):
            add(
                "rating_check_2",
                "REVIEW",
                "Dark, tense or suspenseful mood with rating U.",
                "maturity-ratings",
            )
        if rank <= 1 and VIOLENT_PATTERN.search(lower):
            add(
                "rating_check_3",
                "REVIEW",
                f"The synopsis mentions violence, abuse, drugs or war with rating {rating}: "
                "expected UA13 or higher.",
                "maturity-ratings",
            )
        if rank >= 3 and "Family" in genres:
            add(
                "rating_check_4",
                "REVIEW",
                f"Family genre with rating {rating}: Family requires UA13 or lower.",
                "maturity-ratings",
            )
    return issues


def verdict_of(issues: list[Issue]) -> Verdict:
    if any(issue.severity == "BLOCK" for issue in issues):
        return "BLOCK"
    return "REVIEW" if issues else "PASS"


class ModerationWorkflow:
    def __init__(self, pool: AsyncConnectionPool, chat: Chat, guidelines: GuidelineStore) -> None:
        self._pool = pool
        self._chat = chat
        self._guidelines = guidelines

    async def run(self, title: dict[str, Any], *, requested_by: str) -> ModerationReport:
        issues = rule_issues(title)
        query = f"{title.get('name')} {' '.join(title.get('genres') or [])} {title.get('synopsis')}"
        guidelines = await self._guidelines.search(query[:500], limit=5)

        model_checked = False
        if self._chat.available:
            try:
                issues.extend(await self._model_issues(title, guidelines))
                model_checked = True
            except Exception as error:  # the rules' verdict stands
                log.warning("moderation_model_failed", error=str(error))

        verdict = verdict_of(issues)
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "INSERT INTO ai.moderation_result (title_id, verdict, issues, requested_by) "
                    "VALUES (%s, %s, %s, %s) RETURNING id::text",
                    (
                        title["id"],
                        verdict,
                        Jsonb([issue.model_dump() for issue in issues]),
                        requested_by,
                    ),
                )
            ).fetchone()
        if row is None:  # INSERT ... RETURNING always returns a row
            raise RuntimeError("insert returned no row")
        log.info("moderation_done", title_id=title["id"], verdict=verdict, issues=len(issues))
        return ModerationReport(
            row[0], str(title["id"]), verdict, issues, model_checked, guidelines
        )

    async def flag(
        self, title_id: str, message: str, severity: Severity, *, requested_by: str
    ) -> str:
        """Record an issue a person (via the copilot) raised by hand."""
        issue = Issue(
            source="model", rule="flagged_by_copilot", severity=severity, message=message[:400]
        )
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "INSERT INTO ai.moderation_result (title_id, verdict, issues, requested_by) "
                    "VALUES (%s, %s, %s, %s) RETURNING id::text",
                    (title_id, severity, Jsonb([issue.model_dump()]), requested_by),
                )
            ).fetchone()
        if row is None:  # INSERT ... RETURNING always returns a row
            raise RuntimeError("insert returned no row")
        return str(row[0])

    async def _model_issues(
        self, title: dict[str, Any], guidelines: list[GuidelineHit]
    ) -> list[Issue]:
        facts = {
            key: title.get(key)
            for key in (
                "name",
                "type",
                "synopsis",
                "shortSynopsis",
                "genres",
                "moods",
                "tags",
                "maturityRating",
            )
        }
        user = json.dumps(
            {
                "title": facts,
                "guidelines": [{"id": hit.chunk_id, "text": hit.content} for hit in guidelines],
            }
        )
        reply = await self._chat.complete(
            PROMPT.text,
            user,
            tier="large",
            agent="moderation",
            prompt_version=PROMPT.id,
            json_output=True,
        )
        try:
            report = ModelReport.model_validate_json(reply.text)
        except ValidationError:
            # Retry once with the validation problem stated (structured-output rule, spec 8.5).
            reply = await self._chat.complete(
                PROMPT.text,
                user
                + '\n\nYour last answer was not valid. Answer with JSON only: {"issues": [...]}',
                tier="large",
                agent="moderation",
                prompt_version=PROMPT.id,
                json_output=True,
            )
            report = ModelReport.model_validate_json(reply.text)
        known = {hit.chunk_id for hit in guidelines}
        return [
            Issue(
                source="model",
                rule=issue.rule,
                severity=issue.severity,
                message=issue.message,
                citation=issue.citation if issue.citation in known else None,
            )
            for issue in report.issues
        ]
