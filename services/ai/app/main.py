"""FastAPI application: `uv run uvicorn app.main:app --port 8000`."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

import structlog
from fastapi import FastAPI

from app.api.agent_routes import agents
from app.api.routes import api, health
from app.clients.catalog import CatalogUnavailableError
from app.config import Settings, get_settings
from app.errors import install_error_handlers
from app.jobs.publisher import EventPublisher
from app.log_config import configure_logging
from app.services import USE_SETTINGS, Services, build_services
from app.telemetry import instrument_app, setup_telemetry

log = structlog.get_logger(__name__)

VERSION = "0.3.0"

STARTUP_BACKFILL_ATTEMPTS = 10


async def backfill_when_catalog_is_up(services: Services) -> None:
    """Startup backfill. In local dev the catalog may start after us, so retry for a while."""
    for attempt in range(1, STARTUP_BACKFILL_ATTEMPTS + 1):
        try:
            await services.backfill.run()
            return
        except CatalogUnavailableError as error:
            delay = min(2 * attempt, 15)
            log.info("startup_backfill_waiting_for_catalog", attempt=attempt, error=str(error))
            await asyncio.sleep(delay)
        except Exception:
            log.exception("startup_backfill_failed")
            return
    log.warning("startup_backfill_gave_up")


async def startup_tasks(services: Services, *, backfill: bool) -> None:
    """Runs in the background, so the service answers health checks meanwhile."""
    try:
        await services.embedder.warm_up()
    except Exception:
        log.exception("embedding_model_warm_up_failed")  # searches will load it instead
    try:
        await services.guidelines.sync()
    except Exception:
        log.exception("guidelines_sync_failed")  # retrieval returns nothing until it works
    if backfill:
        await backfill_when_catalog_is_up(services)


def create_app(
    settings: Settings | None = None,
    *,
    models: object = USE_SETTINGS,
    publisher: EventPublisher | None = None,
) -> FastAPI:
    """`models` and `publisher` let tests pass scripted chat models and an in-memory bus."""

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        config = settings or get_settings()
        configure_logging(config.service_name, config.log_level)
        endpoint = config.otel_exporter_otlp_endpoint
        telemetry = setup_telemetry(
            config.service_name, VERSION, str(endpoint) if endpoint is not None else None
        )
        services = await build_services(config, models=models, publisher=publisher)
        app.state.services = services
        task = asyncio.create_task(startup_tasks(services, backfill=config.embed_backfill_on_start))
        # Enrichment/moderation jobs from the content-approval workflow, when configured.
        jobs = (
            asyncio.create_task(services.jobs_consumer.run_forever())
            if services.jobs_consumer is not None
            else None
        )
        log.info(
            "ai_service_started",
            embedding_model=services.embedder.model_id,
            llm_provider=config.llm_provider,
        )
        try:
            yield
        finally:
            for background in (task, jobs):
                if background is not None:
                    background.cancel()
                    with suppress(asyncio.CancelledError):
                        await background
            await services.close()
            telemetry.shutdown()

    app = FastAPI(
        title="StreamPilot AI service",
        description="Semantic search, the ops copilot (LangGraph agents), metadata enrichment, "
        "moderation, guardrails and model-cost tracking.",
        version=VERSION,
        lifespan=lifespan,
        docs_url="/docs",
    )
    install_error_handlers(app)
    instrument_app(app)
    app.include_router(health)
    app.include_router(api)
    app.include_router(agents)
    return app


app = create_app()
