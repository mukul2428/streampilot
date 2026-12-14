"""The service's long-lived objects, built once at startup and shared by every request.

FastAPI routes reach them through `app.state.services`. Building them in one function keeps
the wiring in one readable place, and tests build the same thing against a test database
(with scripted chat models passed in as `models`).
"""

from dataclasses import dataclass

import httpx
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from redis.asyncio import Redis

from app.clients.catalog import CatalogClient
from app.config import Settings
from app.copilot.graph import CopilotGraph
from app.copilot.service import CopilotService
from app.copilot.tools import ToolDeps
from app.db.database import ensure_vector_table, open_pool, register_prompts, run_migrations
from app.guardrails.service import Guardrails
from app.jobs.aws import aws_client
from app.jobs.consumer import SqsJobConsumer
from app.jobs.handlers import AiJobHandlers
from app.jobs.publisher import EventBridgePublisher, EventPublisher
from app.llm.cache import SemanticCache
from app.llm.chat import Chat, ModelSet, create_models
from app.llm.embeddings import Embedder, create_embedding_model
from app.llm.prices import PriceTable
from app.llm.usage import CallTracer, LangfuseTracer, UsageRecorder
from app.prompts import all_prompts
from app.rag.backfill import Backfiller
from app.rag.explain import Explainer
from app.rag.guidelines import GuidelineStore
from app.rag.search import SearchService
from app.rag.store import VectorStore
from app.telemetry import OtelCallTracer
from app.workflows.enrichment import EnrichmentWorkflow
from app.workflows.moderation import ModerationWorkflow

USE_SETTINGS = object()  # build_services(models=...) default: models from the settings


@dataclass
class Services:
    settings: Settings
    pool: AsyncConnectionPool
    checkpoint_pool: AsyncConnectionPool
    http: httpx.AsyncClient
    redis: Redis
    usage: UsageRecorder
    embedder: Embedder
    chat: Chat
    store: VectorStore
    search: SearchService
    backfill: Backfiller
    catalog: CatalogClient
    guidelines: GuidelineStore
    guardrails: Guardrails
    enrichment: EnrichmentWorkflow
    moderation: ModerationWorkflow
    copilot: CopilotService
    jobs: AiJobHandlers
    jobs_consumer: SqsJobConsumer | None
    tracer: LangfuseTracer | None = None
    # The copilot's LangGraph (None without a chat model); the evals drive it directly.
    copilot_graph: CopilotGraph | None = None

    async def close(self) -> None:
        await self.http.aclose()
        await self.redis.aclose()
        if self.tracer is not None:
            self.tracer.shutdown()
        await self.checkpoint_pool.close()
        await self.pool.close()


async def open_checkpoint_pool(database_url: str) -> AsyncConnectionPool:
    """LangGraph's checkpointer needs autocommit and dict rows; its tables live in schema ai."""
    pool = AsyncConnectionPool(
        database_url,
        min_size=1,
        max_size=4,
        kwargs={
            "autocommit": True,
            "prepare_threshold": 0,
            "row_factory": dict_row,
            "options": "-c search_path=ai",
        },
        open=False,
    )
    await pool.open(wait=True, timeout=10)
    return pool


async def build_services(
    settings: Settings,
    *,
    models: object = USE_SETTINGS,
    publisher: EventPublisher | None = None,
) -> Services:
    """Connect, migrate and wire everything. Fails fast on a bad configuration.
    Tests pass scripted `models` and an in-memory `publisher`."""
    # Build the models first: a configuration error should not leave a pool open.
    embedding_model = create_embedding_model(settings)
    model_set = create_models(settings) if models is USE_SETTINGS else models
    if model_set is not None and not isinstance(model_set, ModelSet):
        raise TypeError("models must be a ModelSet or None")

    pool = await open_pool(str(settings.database_url), settings.db_pool_max)
    try:
        await run_migrations(pool)
        await ensure_vector_table(pool, settings.embedding_dimensions)
        await register_prompts(pool, [(p.name, p.version, p.text) for p in all_prompts()])
        checkpoint_pool = await open_checkpoint_pool(str(settings.database_url))
    except Exception:
        await pool.close()
        raise
    checkpointer = AsyncPostgresSaver(checkpoint_pool)  # type: ignore[arg-type]
    await checkpointer.setup()

    tracer = None
    if settings.langfuse_enabled and settings.langfuse_secret_key is not None:
        tracer = LangfuseTracer(
            settings.langfuse_public_key or "",
            settings.langfuse_secret_key.get_secret_value(),
            str(settings.langfuse_host),
        )
    call_tracers: list[CallTracer] = [OtelCallTracer()]
    if tracer is not None:
        call_tracers.append(tracer)
    usage = UsageRecorder(pool, PriceTable(settings.model_prices_json), call_tracers)
    embedder = Embedder(embedding_model, usage)
    redis = Redis.from_url(str(settings.redis_url), socket_connect_timeout=1, socket_timeout=1)
    cache = (
        SemanticCache(
            redis,
            embedder,
            ttl_sec=settings.semantic_cache_ttl_sec,
            threshold=settings.semantic_cache_threshold,
        )
        if settings.semantic_cache_ttl_sec > 0
        else None
    )
    chat = Chat(model_set, usage, cache)
    store = VectorStore(pool)
    http = httpx.AsyncClient()
    catalog = CatalogClient(
        str(settings.catalog_url), settings.internal_token_secret.get_secret_value(), http
    )
    search = SearchService(embedder, store, Explainer(chat))
    guidelines = GuidelineStore(pool, embedder, settings.guidelines_dir)
    guardrails = Guardrails(
        pool,
        chat,
        max_input_chars=settings.max_input_chars,
        classifier=settings.guardrail_classifier,
    )
    enrichment = EnrichmentWorkflow(pool, chat, guidelines, search)
    moderation = ModerationWorkflow(pool, chat, guidelines)
    deps = ToolDeps(
        catalog=catalog,
        search=search,
        guidelines=guidelines,
        usage=usage,
        enrichment=enrichment,
        moderation=moderation,
        timeout_sec=settings.tool_timeout_sec,
    )
    graph = (
        CopilotGraph(
            chat, guardrails, deps, checkpointer, max_tool_calls=settings.copilot_max_tool_calls
        )
        if chat.available
        else None
    )
    backfill = Backfiller(catalog, embedder, store)
    jobs = AiJobHandlers(
        pool,
        catalog,
        chat,
        enrichment,
        moderation,
        backfill,
        publisher or EventBridgePublisher(settings.event_bus_name, aws_client("events", settings)),
    )
    jobs_consumer = (
        SqsJobConsumer(str(settings.ai_jobs_queue_url), jobs, aws_client("sqs", settings))
        if settings.ai_jobs_queue_url is not None
        else None
    )
    return Services(
        settings=settings,
        pool=pool,
        checkpoint_pool=checkpoint_pool,
        http=http,
        redis=redis,
        usage=usage,
        embedder=embedder,
        chat=chat,
        store=store,
        search=search,
        backfill=backfill,
        catalog=catalog,
        guidelines=guidelines,
        guardrails=guardrails,
        enrichment=enrichment,
        moderation=moderation,
        copilot=CopilotService(pool, chat, graph),
        jobs=jobs,
        jobs_consumer=jobs_consumer,
        tracer=tracer,
        copilot_graph=graph,
    )
