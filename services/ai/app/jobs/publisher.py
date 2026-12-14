"""Publish events to the EventBridge bus (boto3 is synchronous: calls run in a thread)."""

import asyncio
import json
from typing import Any, Protocol

from app.telemetry import current_traceparent, producer_span


class EventPublishError(RuntimeError):
    pass


class EventPublisher(Protocol):
    async def publish(self, event: dict[str, Any]) -> None: ...


class EventBridgePublisher:
    def __init__(self, bus_name: str, client: Any) -> None:
        self._bus = bus_name
        self._client = client

    async def publish(self, event: dict[str, Any]) -> None:
        detail_type = f"{event['type']}.v{event['version']}"
        attributes = {
            "messaging.system": "aws_eventbridge",
            "messaging.operation.type": "send",
            "messaging.destination.name": self._bus,
            "messaging.message.id": str(event["id"]),
        }
        with producer_span(f"publish {detail_type}", attributes):
            # The consumer continues this trace (see app.telemetry.consumer_span).
            traceparent = current_traceparent()
            if traceparent is not None and "traceparent" not in event:
                event = {**event, "traceparent": traceparent}
            entry = {
                "EventBusName": self._bus,
                "Source": event["source"],
                "DetailType": detail_type,
                "Detail": json.dumps(event),
            }
            result = await asyncio.to_thread(self._client.put_events, Entries=[entry])
        if result.get("FailedEntryCount", 0):
            failed = result["Entries"][0]
            raise EventPublishError(
                f"EventBridge rejected {event['type']}: {failed.get('ErrorCode')} "
                f"{failed.get('ErrorMessage')}"
            )


class InMemoryPublisher:
    """For tests: keeps what would have been published."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def publish(self, event: dict[str, Any]) -> None:
        self.events.append(event)

    def of_type(self, event_type: str) -> list[dict[str, Any]]:
        return [event for event in self.events if event["type"] == event_type]
