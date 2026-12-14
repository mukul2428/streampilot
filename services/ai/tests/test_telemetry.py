"""Trace context and GenAI spans, checked against an in-memory span exporter."""

import json
from typing import Any

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind

from app.jobs.publisher import EventBridgePublisher
from app.llm.usage import ModelCall
from app.telemetry import (
    OtelCallTracer,
    add_trace_ids,
    consumer_span,
    current_traceparent,
    tracer,
)

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-00f067aa0ba902b7-01"

_exporter = InMemorySpanExporter()


@pytest.fixture(scope="module", autouse=True)
def _provider() -> None:
    # The global provider can be set once per process; app.telemetry's tracer is a proxy to it.
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(_exporter))
    trace.set_tracer_provider(provider)


@pytest.fixture
def spans() -> InMemorySpanExporter:
    _exporter.clear()
    return _exporter


def only(exporter: InMemorySpanExporter, name: str) -> ReadableSpan:
    matching = [span for span in exporter.get_finished_spans() if span.name == name]
    assert len(matching) == 1, [span.name for span in exporter.get_finished_spans()]
    return matching[0]


def test_a_consumer_span_continues_the_publishers_trace(spans: InMemorySpanExporter) -> None:
    with consumer_span("process TitleEnriched.v1", TRACEPARENT, {"messaging.system": "aws_sqs"}):
        pass
    span = only(spans, "process TitleEnriched.v1")
    assert span.kind == SpanKind.CONSUMER
    assert format(span.context.trace_id, "032x") == TRACE_ID
    assert span.parent is not None
    assert format(span.parent.span_id, "016x") == "00f067aa0ba902b7"


def test_a_failing_job_marks_its_span_as_an_error(spans: InMemorySpanExporter) -> None:
    with (
        pytest.raises(RuntimeError),
        consumer_span("process ModerationRequested.v1", None, {}),
    ):
        raise RuntimeError("model down")
    span = only(spans, "process ModerationRequested.v1")
    assert not span.status.is_ok
    assert [event.name for event in span.events] == ["exception"]


def test_outside_a_span_there_is_no_traceparent() -> None:
    assert current_traceparent() is None


async def test_published_events_carry_the_traceparent(spans: InMemorySpanExporter) -> None:
    sent: list[dict[str, Any]] = []

    class FakeEventBridge:
        def put_events(self, Entries: list[dict[str, Any]]) -> dict[str, Any]:  # noqa: N803
            sent.extend(Entries)
            return {"FailedEntryCount": 0, "Entries": []}

    publisher = EventBridgePublisher("streampilot", FakeEventBridge())
    event = {"id": "e-1", "type": "TitleEnriched", "version": 1, "source": "streampilot.ai"}
    with tracer.start_as_current_span("job"):
        await publisher.publish(event)

    detail = json.loads(sent[0]["Detail"])
    producer = only(spans, "publish TitleEnriched.v1")
    assert producer.kind == SpanKind.PRODUCER
    trace_id = format(producer.context.trace_id, "032x")
    span_id = format(producer.context.span_id, "016x")
    assert detail["traceparent"].startswith(f"00-{trace_id}-{span_id}-")
    assert "traceparent" not in event  # the caller's dict is not changed


def test_model_calls_become_gen_ai_spans(spans: InMemorySpanExporter) -> None:
    call = ModelCall(
        agent="enrichment",
        operation="chat",
        provider="ollama",
        model="qwen3:4b-instruct",
        input_tokens=812,
        output_tokens=230,
        latency_ms=1500,
        prompt_version="metadata.v2",
    )
    OtelCallTracer().record(call, cost_usd=0.0012)

    span = only(spans, "chat qwen3:4b-instruct")
    attributes = dict(span.attributes or {})
    assert span.kind == SpanKind.CLIENT
    assert attributes["gen_ai.provider.name"] == "ollama"
    assert attributes["gen_ai.usage.input_tokens"] == 812
    assert attributes["gen_ai.usage.output_tokens"] == 230
    assert attributes["streampilot.cost_usd"] == pytest.approx(0.0012)
    assert attributes["streampilot.prompt_version"] == "metadata.v2"
    assert span.end_time is not None
    assert span.start_time is not None
    assert span.end_time - span.start_time == 1500 * 1_000_000


def test_log_lines_carry_the_trace_ids() -> None:
    assert add_trace_ids(None, "info", {"message": "outside"}) == {"message": "outside"}
    with tracer.start_as_current_span("request") as span:
        line = add_trace_ids(None, "info", {"message": "inside"})
    assert line["trace_id"] == format(span.get_span_context().trace_id, "032x")
    assert line["span_id"] == format(span.get_span_context().span_id, "016x")


def test_queue_depth_reports_the_queue_and_its_dead_letter_queue() -> None:
    from app.jobs.consumer import queue_depth

    url = "http://localhost:4566/000000000000/ai-jobs"

    class FakeSqs:
        def get_queue_attributes(self, QueueUrl: str, AttributeNames: list[str]) -> Any:  # noqa: N803
            if QueueUrl == url:
                return {
                    "Attributes": {
                        "ApproximateNumberOfMessages": "4",
                        "ApproximateNumberOfMessagesNotVisible": "1",
                    }
                }
            raise RuntimeError("AWS.SimpleQueueService.NonExistentQueue")

    points = {
        (p.attributes["messaging.destination.name"], p.attributes["state"]): p.value
        for p in queue_depth(FakeSqs(), url)
        if p.attributes is not None
    }
    # The DLQ could not be read, so it is left out rather than reported as empty.
    assert points == {("ai-jobs", "visible"): 4, ("ai-jobs", "in_flight"): 1}
