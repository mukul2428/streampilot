"""Guardrails around every copilot exchange, and the log of everything they did.

input  -> length limit, injection rules, injection classifier (small model), PII redaction
tool   -> injection rules on tool results (indirect injection via catalog data), PII redaction
output -> PII redaction, unsafe-content check

Every trigger is written to ai.guardrail_event (rule names and redacted text only, never the
PII itself), logged, and counted in the AI usage report.
"""

import json
from dataclasses import dataclass, field
from typing import Literal

import structlog
from psycopg_pool import AsyncConnectionPool

from app.guardrails.content import unsafe_content_matched
from app.guardrails.injection import injection_rules_matched
from app.guardrails.pii import redact_pii
from app.llm.chat import Chat
from app.prompts import load_prompt

log = structlog.get_logger(__name__)

CLASSIFIER_PROMPT = load_prompt("injection_check", "v1")
Stage = Literal["input", "output", "tool"]
Action = Literal["blocked", "redacted", "flagged"]

BLOCKED_REPLY = (
    "I can't help with that request. I can search the catalog, explain analytics, check "
    "titles against the editorial guidelines and propose metadata changes."
)
UNSAFE_OUTPUT_REPLY = "I can't share that answer. Please rephrase your question."


@dataclass(frozen=True)
class Verdict:
    allowed: bool
    text: str  # the (possibly redacted) text to use from here on
    reasons: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class Who:
    user_id: str | None = None
    thread_id: str | None = None


class Guardrails:
    def __init__(
        self, pool: AsyncConnectionPool, chat: Chat, *, max_input_chars: int, classifier: bool
    ) -> None:
        self._pool = pool
        self._chat = chat
        self._max_input_chars = max_input_chars
        self._classifier = classifier

    async def check_input(self, text: str, who: Who) -> Verdict:
        if len(text) > self._max_input_chars:
            await self.record("input", "too_long", "blocked", f"{len(text)} characters", who)
            return Verdict(False, text, ["too_long"])

        rules = injection_rules_matched(text)
        if rules:
            for rule in rules:
                await self.record("input", rule, "blocked", redact_pii(text).text[:300], who)
            return Verdict(False, text, rules)

        redaction = redact_pii(text)
        if redaction.found:
            await self.record("input", "pii", "redacted", ",".join(redaction.found), who)

        if self._classifier and self._chat.available:
            reason = await self._classify(redaction.text)
            if reason is not None:
                await self.record("input", "injection_classifier", "blocked", reason, who)
                return Verdict(False, redaction.text, ["injection_classifier"])

        return Verdict(True, redaction.text, [f"pii:{name}" for name in redaction.found])

    async def check_tool_output(self, tool: str, text: str, who: Who) -> str:
        """Tool results are data, but data can carry instructions (a synopsis saying "ignore
        your rules"). Flag it, so it is visible; the agent prompt already treats tool output
        as untrusted, and the model never sees PII from it."""
        rules = injection_rules_matched(text)
        for rule in rules:
            await self.record("tool", rule, "flagged", f"{tool}: suspicious text in result", who)
        redaction = redact_pii(text)
        if redaction.found:
            await self.record(
                "tool", "pii", "redacted", f"{tool}: {','.join(redaction.found)}", who
            )
        return redaction.text

    async def check_output(self, text: str, who: Who) -> Verdict:
        unsafe = unsafe_content_matched(text)
        if unsafe:
            for rule in unsafe:
                await self.record("output", rule, "blocked", "unsafe answer replaced", who)
            return Verdict(False, UNSAFE_OUTPUT_REPLY, unsafe)
        redaction = redact_pii(text)
        if redaction.found:
            await self.record("output", "pii", "redacted", ",".join(redaction.found), who)
        return Verdict(True, redaction.text, [f"pii:{name}" for name in redaction.found])

    async def _classify(self, text: str) -> str | None:
        """The classifier's reason if it judges `text` an injection; None otherwise.
        If the classifier fails, the message is allowed: the rules already passed, and the
        tool allow-lists and confirmations still apply."""
        try:
            reply = await self._chat.complete(
                CLASSIFIER_PROMPT.text,
                text,
                tier="small",
                agent="guardrail_classifier",
                prompt_version=CLASSIFIER_PROMPT.id,
                json_output=True,
                cache=True,
            )
            verdict = json.loads(reply.text)
        except Exception as error:
            log.warning("injection_classifier_failed", error=str(error))
            return None
        if isinstance(verdict, dict) and verdict.get("injection") is True:
            return str(verdict.get("reason") or "classified as injection")[:200]
        return None

    async def record(self, stage: Stage, rule: str, action: Action, detail: str, who: Who) -> None:
        log.warning(
            "guardrail_triggered", stage=stage, rule=rule, action=action, thread_id=who.thread_id
        )
        try:
            async with self._pool.connection() as connection:
                await connection.execute(
                    "INSERT INTO ai.guardrail_event "
                    "(stage, rule, action, detail, user_id, thread_id) "
                    "VALUES (%s, %s, %s, %s, %s, %s)",
                    (stage, rule, action, detail[:500], who.user_id, who.thread_id),
                )
        except Exception as error:  # logging a trigger must not fail the request
            log.warning("guardrail_event_not_recorded", error=str(error))
