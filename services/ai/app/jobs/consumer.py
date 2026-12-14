"""Pull jobs from the ai-jobs SQS queue (at-least-once).

A message is deleted only after its job succeeds. A failed job becomes visible again after the
queue's visibility timeout (300 s, long enough for a local model) and is retried; after 5
receives SQS moves it to ai-jobs-dlq. An unreadable message is never deleted, so it also ends
up in the DLQ instead of disappearing. Jobs run one at a time: the model is the bottleneck.
"""

import asyncio
from typing import Any

import structlog
from pydantic import ValidationError

from app.jobs.events import envelope_from_body
from app.jobs.handlers import AiJobHandlers
from app.telemetry import consumer_span

log = structlog.get_logger(__name__)

ERROR_BACKOFF_SEC = 5


class SqsJobConsumer:
    def __init__(
        self,
        queue_url: str,
        handlers: AiJobHandlers,
        client: Any,
        *,
        wait_time_sec: int = 10,
    ) -> None:
        self._queue_url = queue_url
        self._handlers = handlers
        self._client = client
        self._wait = wait_time_sec

    async def run_forever(self) -> None:
        log.info("ai_jobs_consumer_started", queue=self._queue_url)
        await self._handlers.prune()
        while True:
            try:
                await self.poll_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("ai_jobs_receive_failed")
                await asyncio.sleep(ERROR_BACKOFF_SEC)

    async def poll_once(self) -> int:
        """Receive one batch and handle it; returns how many messages were completed."""
        response = await asyncio.to_thread(
            self._client.receive_message,
            QueueUrl=self._queue_url,
            MaxNumberOfMessages=5,
            WaitTimeSeconds=self._wait,
            MessageSystemAttributeNames=["ApproximateReceiveCount"],
        )
        completed = 0
        for message in response.get("Messages", []):
            receives = message.get("Attributes", {}).get("ApproximateReceiveCount")
            try:
                event = envelope_from_body(message["Body"])
            except (ValidationError, ValueError) as error:
                log.error("ai_job_unreadable", error=str(error), receives=receives)
                continue
            attributes = {
                "messaging.system": "aws_sqs",
                "messaging.operation.type": "process",
                "messaging.destination.name": self._queue_url.rsplit("/", 1)[-1],
                "messaging.message.id": str(event.id),
                "streampilot.event.type": event.key,
            }
            try:
                with consumer_span(f"process {event.key}", event.traceparent, attributes):
                    outcome = await self._handlers.handle(event)
            except Exception:
                log.exception(
                    "ai_job_failed", event_id=str(event.id), type=event.key, receives=receives
                )
                continue
            await asyncio.to_thread(
                self._client.delete_message,
                QueueUrl=self._queue_url,
                ReceiptHandle=message["ReceiptHandle"],
            )
            completed += 1
            log.info("ai_job_completed", event_id=str(event.id), type=event.key, outcome=outcome)
        return completed
