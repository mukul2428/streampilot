"""The service's long-lived objects, built once at startup and shared by every request.

FastAPI routes reach them through `app.state.services`. Building them in one function keeps
the wiring in one readable place, and tests build the same thing against a test database.
"""

from dataclasses import dataclass

import httpx
from psycopg_pool import AsyncConnectionPool

from app.clients.catalog import CatalogClient
from app.config import Settings
from app.db.database import ensure_vector_table, open_pool, run_migrations
from app.llm.chat import Chat, create_chat_model
from app.llm.embeddings import Embedder, create_embedding_model
from app.llm.prices import PriceTable
from app.llm.usage import LangfuseTracer, UsageRecorder
from app.rag.backfill import Backfiller
from app.rag.explain import Explainer
from app.rag.search import SearchService
from app.rag.store import VectorStore


@dataclass
class Services:
    settings: Settings
    pool: AsyncConnectionPool
    http: httpx.AsyncClient
    usage: UsageRecorder
    embedder: Embedder
    store: VectorStore
    search: SearchService
    backfill: Backfiller
    tracer: LangfuseTracer | None = None

    async def close(self) -> None:
        await self.http.aclose()
        if self.tracer is not None:
            self.tracer.shutdown()
        await self.pool.close()


async def build_services(settings: Settings) -> Services:
    """Connect, migrate and wire everything. Fails fast on a bad configuration."""
    # Build the models first: a configuration error should not leave a pool open.
    embedding_model = create_embedding_model(settings)
    chat_model = create_chat_model(settings)

    pool = await open_pool(str(settings.database_url), settings.db_pool_max)
    try:
        await run_migrations(pool)
        await ensure_vector_table(pool, settings.embedding_dimensions)
    except Exception:
        await pool.close()
        raise

    tracer = None
    if settings.langfuse_enabled and settings.langfuse_secret_key is not None:
        tracer = LangfuseTracer(
            settings.langfuse_public_key or "",
            settings.langfuse_secret_key.get_secret_value(),
            str(settings.langfuse_host),
        )
    usage = UsageRecorder(pool, PriceTable(settings.model_prices_json), tracer)
    embedder = Embedder(embedding_model, usage)
    store = VectorStore(pool)
    http = httpx.AsyncClient()
    catalog = CatalogClient(
        str(settings.catalog_url), settings.internal_token_secret.get_secret_value(), http
    )
    return Services(
        settings=settings,
        pool=pool,
        http=http,
        usage=usage,
        embedder=embedder,
        store=store,
        search=SearchService(embedder, store, Explainer(Chat(chat_model, settings, usage))),
        backfill=Backfiller(catalog, embedder, store),
        tracer=tracer,
    )
