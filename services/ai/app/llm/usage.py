"""Records every model call: a row in ai.llm_call, a log line, and (if configured) a Langfuse trace.

Recording must never break the feature that made the call, so failures are logged and swallowed.
"""

from dataclasses import dataclass
from typing import Any, Literal, Protocol

import structlog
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


class UsageRecorder:
    def __init__(
        self, pool: AsyncConnectionPool, prices: PriceTable, tracer: CallTracer | None = None
    ) -> None:
        self._pool = pool
        self._prices = prices
        self._tracer = tracer

    async def record(self, call: ModelCall) -> float:
        cost = self._prices.cost_usd(
            call.provider, call.model, call.input_tokens, call.output_tokens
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
        try:
            async with self._pool.connection() as connection:
                await connection.execute(
                    """
                    INSERT INTO ai.llm_call (trace_id, agent, operation, provider, model,
                        prompt_version, input_tokens, output_tokens, cost_usd, latency_ms,
                        cache_hit)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        call.trace_id,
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
                    ),
                )
        except Exception as error:  # cost tracking must not fail the request
            log.warning("model_call_not_recorded", error=str(error))
        if self._tracer is not None:
            try:
                self._tracer.record(call, cost)
            except Exception as error:
                log.warning("model_call_not_traced", error=str(error))
        return cost

    async def summary(self, since_days: int) -> list[dict[str, Any]]:
        """Calls, tokens and cost per feature and model over the last `since_days` days."""
        async with self._pool.connection() as connection:
            cursor = await connection.execute(
                """
                SELECT agent, operation, provider, model,
                       count(*) AS calls,
                       sum(input_tokens) AS input_tokens,
                       sum(output_tokens) AS output_tokens,
                       sum(cost_usd) AS cost_usd,
                       round(avg(latency_ms)) AS avg_latency_ms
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
                "inputTokens": int(input_tokens),
                "outputTokens": int(output_tokens),
                "costUsd": float(cost_usd),
                "avgLatencyMs": int(avg_latency_ms),
            }
            for (
                agent,
                operation,
                provider,
                model,
                calls,
                input_tokens,
                output_tokens,
                cost_usd,
                avg_latency_ms,
            ) in rows
        ]
