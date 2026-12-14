"""Records every model call: a row in ai.llm_call, a log line, and (if configured) a Langfuse trace.

Recording must never break the feature that made the call, so failures are logged and swallowed.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import structlog
from opentelemetry import trace
from psycopg_pool import AsyncConnectionPool

from app.llm.prices import PriceTable

log = structlog.get_logger(__name__)


@dataclass(frozen=True)
class ModelCall:
    agent: str  # the feature, e.g. "semantic_search", "backfill", "why_matched"
    operation: Literal["embedding", "chat"]
    provider: str
    model: str
    input_tokens: int
    latency_ms: int
    output_tokens: int = 0
    prompt_version: str | None = None
    trace_id: str | None = None
    cache_hit: bool = False
    saved_usd: float = 0.0  # for a cache hit: what the reused answer cost originally
    input_preview: str | None = None
    output_preview: str | None = None


class CallTracer(Protocol):
    def record(self, call: ModelCall, cost_usd: float) -> None: ...


class LangfuseTracer:
    """Sends each call to Langfuse as a generation or embedding observation."""

    def __init__(self, public_key: str, secret_key: str, host: str) -> None:
        from langfuse import Langfuse  # imported only when tracing is enabled

        self._client = Langfuse(public_key=public_key, secret_key=secret_key, host=host)

    def record(self, call: ModelCall, cost_usd: float) -> None:
        observation = self._client.start_observation(
            name=call.agent,
            as_type="embedding" if call.operation == "embedding" else "generation",
            model=call.model,
            input=call.input_preview,
            output=call.output_preview,
            version=call.prompt_version,
            usage_details={"input": call.input_tokens, "output": call.output_tokens},
            cost_details={"total": cost_usd},
            metadata={"provider": call.provider, "latency_ms": call.latency_ms},
        )
        observation.end()

    def shutdown(self) -> None:
        self._client.shutdown()


def _current_trace_id() -> str | None:
    span_context = trace.get_current_span().get_span_context()
    return format(span_context.trace_id, "032x") if span_context.is_valid else None


class UsageRecorder:
    def __init__(
        self, pool: AsyncConnectionPool, prices: PriceTable, tracers: Sequence[CallTracer] = ()
    ) -> None:
        self._pool = pool
        self._prices = prices
        self._tracers = tuple(tracers)

    async def record(self, call: ModelCall) -> float:
        cost = (
            0.0
            if call.cache_hit
            else self._prices.cost_usd(
                call.provider, call.model, call.input_tokens, call.output_tokens
            )
        )
        log.info(
            "model_call",
            agent=call.agent,
            operation=call.operation,
            provider=call.provider,
            model=call.model,
            input_tokens=call.input_tokens,
            output_tokens=call.output_tokens,
            cost_usd=round(cost, 8),
            latency_ms=call.latency_ms,
        )
        # Without an explicit id (the copilot uses its thread id), link the row to the trace.
        trace_id = call.trace_id or _current_trace_id()
        try:
            async with self._pool.connection() as connection:
                await connection.execute(
                    """
                    INSERT INTO ai.llm_call (trace_id, agent, operation, provider, model,
                        prompt_version, input_tokens, output_tokens, cost_usd, latency_ms,
                        cache_hit, saved_usd)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        trace_id,
                        call.agent,
                        call.operation,
                        call.provider,
                        call.model,
                        call.prompt_version,
                        call.input_tokens,
                        call.output_tokens,
                        cost,
                        call.latency_ms,
                        call.cache_hit,
                        call.saved_usd,
                    ),
                )
        except Exception as error:  # cost tracking must not fail the request
            log.warning("model_call_not_recorded", error=str(error))
        for tracer in self._tracers:
            try:
                tracer.record(call, cost)
            except Exception as error:
                log.warning("model_call_not_traced", error=str(error))
        return cost

    async def summary(self, since_days: int) -> list[dict[str, Any]]:
        """Calls, tokens, cost and cache use per feature and model over the last days."""
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT agent, operation, provider, model,
                       count(*) AS calls,
                       count(*) FILTER (WHERE cache_hit) AS cache_hits,
                       sum(input_tokens) AS input_tokens,
                       sum(output_tokens) AS output_tokens,
                       sum(cost_usd) AS cost_usd,
                       sum(saved_usd) AS saved_usd,
                       round(avg(latency_ms) FILTER (WHERE NOT cache_hit)) AS avg_latency_ms
                FROM ai.llm_call
                WHERE created_at >= now() - make_interval(days => %s)
                GROUP BY agent, operation, provider, model
                ORDER BY cost_usd DESC, calls DESC
                """,
                (since_days,),
            )
            rows = await cursor.fetchall()
        return [
            {
                "agent": agent,
                "operation": operation,
                "provider": provider,
                "model": model,
                "calls": int(calls),
                "cacheHits": int(cache_hits),
                "inputTokens": int(input_tokens),
                "outputTokens": int(output_tokens),
                "costUsd": float(cost_usd),
                "savedUsd": float(saved_usd),
                "avgLatencyMs": int(avg_latency_ms or 0),
            }
            for (
                agent,
                operation,
                provider,
                model,
                calls,
                cache_hits,
                input_tokens,
                output_tokens,
                cost_usd,
                saved_usd,
                avg_latency_ms,
            ) in rows
        ]

    async def guardrail_counts(self, since_days: int) -> list[dict[str, Any]]:
        """How often each guardrail rule fired, and what it did."""
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT stage, rule, action, count(*) AS events
                FROM ai.guardrail_event
                WHERE created_at >= now() - make_interval(days => %s)
                GROUP BY stage, rule, action
                ORDER BY events DESC
                """,
                (since_days,),
            )
            rows = await cursor.fetchall()
        return [
            {"stage": stage, "rule": rule, "action": action, "events": int(events)}
            for stage, rule, action, events in rows
        ]
