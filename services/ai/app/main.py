"""FastAPI application: `uv run uvicorn app.main:app --port 8000`."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

import structlog
from fastapi import FastAPI

from app.api.routes import api, health
from app.clients.catalog import CatalogUnavailableError
from app.config import Settings, get_settings
from app.errors import install_error_handlers
from app.log_config import configure_logging
from app.services import Services, build_services

log = structlog.get_logger(__name__)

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


def create_app(settings: Settings | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        config = settings or get_settings()
        configure_logging(config.service_name, config.log_level)
        services = await build_services(config)
        app.state.services = services
        task = (
            asyncio.create_task(backfill_when_catalog_is_up(services))
            if config.embed_backfill_on_start
            else None
        )
        log.info("ai_service_started", embedding_model=services.embedder.model_id)
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
            await services.close()

    app = FastAPI(
        title="StreamPilot AI service",
        description="Semantic search, similar titles and model-cost tracking.",
        version="0.2.0",
        lifespan=lifespan,
        docs_url="/docs",
    )
    install_error_handlers(app)
    app.include_router(health)
    app.include_router(api)
    return app


app = create_app()
