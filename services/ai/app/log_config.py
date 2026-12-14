"""Structured JSON logs (structlog), one line per event, like the Node services' pino logs."""

import logging
import sys

import structlog

from app.telemetry import add_trace_ids, export_log


def configure_logging(service: str, level: str) -> None:
    logging.basicConfig(format="%(message)s", stream=sys.stdout, level=level.upper())
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            add_trace_ids,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", key="time"),
            structlog.processors.EventRenamer("message"),
            structlog.processors.format_exc_info,
            export_log,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(logging.getLevelName(level.upper())),
        logger_factory=structlog.PrintLoggerFactory(),
        cache_logger_on_first_use=True,
    )
    structlog.contextvars.bind_contextvars(service=service)
    # httpx logs every request at INFO as plain text; keep only its warnings.
    logging.getLogger("httpx").setLevel(logging.WARNING)
