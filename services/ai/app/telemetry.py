"""OpenTelemetry for the AI service: traces, metrics and logs over OTLP to the local collector.

Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (tests and CI export nothing). When on:

- FastAPI server spans continue the BFF's trace (W3C `traceparent` header),
- httpx client spans cover calls to the catalog and to Ollama, psycopg spans cover SQL,
- every model call becomes a GenAI span with token and cost attributes (OtelCallTracer),
- jobs from SQS continue the trace stamped on the event envelope (consumer_span),
- structlog lines carry trace_id/span_id and are also exported as OTLP log records.

The API calls (tracer, meter, propagation) are no-ops until setup_telemetry installs the SDK,
so the rest of the code can use them unconditionally.
"""

import os
import time
from collections.abc import Callable, Iterator, MutableMapping
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI
from opentelemetry import context, metrics, propagate, trace
from opentelemetry.logs import SeverityNumber, get_logger_provider
from opentelemetry.trace import Span, SpanKind, Status, StatusCode

from app.llm.usage import ModelCall

TRACER_NAME = "streampilot.ai"
tracer = trace.get_tracer(TRACER_NAME)
meter = metrics.get_meter(TRACER_NAME)

# The URLs that carry no useful trace (probes, docs).
EXCLUDED_URLS = "health,docs,openapi.json"


@dataclass(frozen=True)
class Telemetry:
    enabled: bool
    shutdown: Callable[[], None]


def instrument_app(app: FastAPI) -> None:
    """Server spans for every request. Safe without the SDK: spans are no-ops until setup."""
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

    FastAPIInstrumentor.instrument_app(app, excluded_urls=EXCLUDED_URLS)


def setup_telemetry(service_name: str, version: str, endpoint: str | None) -> Telemetry:
    """Install the SDK and the client instrumentations; returns how to flush on shutdown."""
    if not endpoint or os.environ.get("OTEL_SDK_DISABLED", "").lower() == "true":
        return Telemetry(enabled=False, shutdown=lambda: None)

    # Imported here so the SDK is only loaded when telemetry is on.
    from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
    from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
    from opentelemetry.instrumentation.psycopg import PsycopgInstrumentor
    from opentelemetry.logs import set_logger_provider
    from opentelemetry.sdk.logs import LoggerProvider
    from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    base = endpoint.rstrip("/")
    resource = Resource.create(
        {
            "service.name": service_name,
            "service.version": version,
            "deployment.environment.name": os.environ.get("APP_ENV", "local"),
        }
    )
    tracer_provider = TracerProvider(resource=resource)
    tracer_provider.add_span_processor(
        BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{base}/v1/traces"))
    )
    trace.set_tracer_provider(tracer_provider)

    meter_provider = MeterProvider(
        resource=resource,
        metric_readers=[
            PeriodicExportingMetricReader(
                OTLPMetricExporter(endpoint=f"{base}/v1/metrics"), export_interval_millis=15_000
            )
        ],
    )
    metrics.set_meter_provider(meter_provider)

    logger_provider = LoggerProvider(resource=resource)
    logger_provider.add_log_record_processor(
        BatchLogRecordProcessor(OTLPLogExporter(endpoint=f"{base}/v1/logs"))
    )
    set_logger_provider(logger_provider)

    HTTPXClientInstrumentor().instrument()  # type: ignore[no-untyped-call]
    PsycopgInstrumentor().instrument(enable_commenter=False)  # type: ignore[no-untyped-call]

    def shutdown() -> None:
        for provider in (tracer_provider, meter_provider, logger_provider):
            provider.shutdown()

    return Telemetry(enabled=True, shutdown=shutdown)


# --- trace context on events -------------------------------------------------------------


def current_traceparent() -> str | None:
    """The W3C `traceparent` of the active span, or None when nothing is traced."""
    carrier: dict[str, str] = {}
    propagate.inject(carrier)
    return carrier.get("traceparent")


def current_trace_id() -> str | None:
    span_context = trace.get_current_span().get_span_context()
    return format(span_context.trace_id, "032x") if span_context.is_valid else None


@contextmanager
def _span(
    name: str, kind: SpanKind, attributes: dict[str, Any], parent: context.Context | None = None
) -> Iterator[Span]:
    with tracer.start_as_current_span(
        name, context=parent, kind=kind, attributes=attributes, record_exception=False
    ) as span:
        try:
            yield span
        except BaseException as error:
            span.record_exception(error)
            span.set_status(Status(StatusCode.ERROR, type(error).__name__))
            raise


def producer_span(name: str, attributes: dict[str, Any]) -> AbstractContextManager[Span]:
    """A PRODUCER span around publishing an event."""
    return _span(name, SpanKind.PRODUCER, attributes)


def consumer_span(
    name: str, traceparent: str | None, attributes: dict[str, Any]
) -> AbstractContextManager[Span]:
    """A CONSUMER span that continues the trace of the request that published the event."""
    parent = propagate.extract({"traceparent": traceparent}) if traceparent else None
    return _span(name, SpanKind.CONSUMER, attributes, parent)


# --- model calls -------------------------------------------------------------------------


class OtelCallTracer:
    """Turns each recorded model call into a GenAI span and token/cost metrics.

    UsageRecorder reports a call after it finished, so the span is recorded with the call's
    real start and end times. It sits next to the httpx span of the request to the model.
    """

    def __init__(self) -> None:
        self._tokens = meter.create_histogram(
            "gen_ai.client.token.usage", unit="{token}", description="Tokens per model call"
        )
        self._duration = meter.create_histogram(
            "gen_ai.client.operation.duration", unit="s", description="Model call latency"
        )
        self._cost = meter.create_counter(
            "streampilot.llm.cost", unit="USD", description="Model spend (0 for cache hits)"
        )
        self._calls = meter.create_counter(
            "streampilot.llm.calls", unit="{call}", description="Model calls, cache hits included"
        )

    def record(self, call: ModelCall, cost_usd: float) -> None:
        operation = "embeddings" if call.operation == "embedding" else "chat"
        common = {
            "gen_ai.operation.name": operation,
            "gen_ai.provider.name": call.provider,
            "gen_ai.request.model": call.model,
            "streampilot.agent": call.agent,
        }
        end = time.time_ns()
        span = tracer.start_span(
            f"{operation} {call.model}",
            kind=SpanKind.CLIENT,
            start_time=end - call.latency_ms * 1_000_000,
            attributes={
                **common,
                "gen_ai.usage.input_tokens": call.input_tokens,
                "gen_ai.usage.output_tokens": call.output_tokens,
                "streampilot.prompt_version": call.prompt_version or "",
                "streampilot.cost_usd": cost_usd,
                "streampilot.cache_hit": call.cache_hit,
            },
        )
        span.end(end_time=end)

        self._calls.add(1, {**common, "streampilot.cache_hit": call.cache_hit})
        if call.cache_hit:
            return
        self._tokens.record(call.input_tokens, {**common, "gen_ai.token.type": "input"})
        if call.output_tokens:
            self._tokens.record(call.output_tokens, {**common, "gen_ai.token.type": "output"})
        self._duration.record(call.latency_ms / 1000, common)
        self._cost.add(cost_usd, common)


# --- logs --------------------------------------------------------------------------------

_SEVERITY = {
    "debug": SeverityNumber.DEBUG,
    "info": SeverityNumber.INFO,
    "warning": SeverityNumber.WARN,
    "error": SeverityNumber.ERROR,
    "exception": SeverityNumber.ERROR,
    "critical": SeverityNumber.FATAL,
}


def add_trace_ids(_: Any, __: str, event: MutableMapping[str, Any]) -> MutableMapping[str, Any]:
    """structlog processor: put the active trace and span ids on the line (Loki <-> Tempo)."""
    span_context = trace.get_current_span().get_span_context()
    if span_context.is_valid:
        event["trace_id"] = format(span_context.trace_id, "032x")
        event["span_id"] = format(span_context.span_id, "016x")
    return event


def export_log(_: Any, method: str, event: MutableMapping[str, Any]) -> MutableMapping[str, Any]:
    """structlog processor: also send the line as an OTLP log record (no-op without the SDK)."""
    attributes = {
        key: value if isinstance(value, str | int | float | bool) else str(value)
        for key, value in event.items()
        if key not in {"message", "level", "time", "trace_id", "span_id"}
    }
    get_logger_provider().get_logger(TRACER_NAME).emit(
        severity_number=_SEVERITY.get(method, SeverityNumber.INFO),
        severity_text=method.upper(),
        body=str(event.get("message", "")),
        attributes=attributes,
    )
    return event
