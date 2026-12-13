"""Postgres access: a connection pool, versioned SQL migrations, and the vector table.

Migrations are plain SQL files in app/db/migrations, applied in name order, each once,
inside a transaction. The vector table is created from code because its column size
depends on the configured embedding model (see ensure_vector_table).
"""

from importlib import resources

import structlog
from pgvector.psycopg import register_vector_async
from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

log = structlog.get_logger(__name__)

# Serialises migrations when several instances start at once (any constant works).
MIGRATION_LOCK_ID = 727_001


async def _configure(connection: AsyncConnection) -> None:
    await register_vector_async(connection)


async def open_pool(database_url: str, max_size: int) -> AsyncConnectionPool:
    pool = AsyncConnectionPool(
        database_url,
        min_size=1,
        max_size=max_size,
        configure=_configure,
        kwargs={"options": "-c statement_timeout=10000"},
        open=False,
    )
    await pool.open(wait=True, timeout=10)
    return pool


async def run_migrations(pool: AsyncConnectionPool) -> list[str]:
    """Apply new migrations; returns the names applied. Safe to call on every start."""
    files = sorted(
        (
            entry
            for entry in resources.files("app.db.migrations").iterdir()
            if entry.name.endswith(".sql")
        ),
        key=lambda entry: entry.name,
    )
    applied: list[str] = []
    async with pool.connection() as connection:
        await connection.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_ID,))
        try:
            await connection.execute(
                "CREATE TABLE IF NOT EXISTS ai.schema_migrations "
                "(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
            )
            done = {
                row[0]
                for row in await (
                    await connection.execute("SELECT version FROM ai.schema_migrations")
                ).fetchall()
            }
            for entry in files:
                if entry.name in done:
                    continue
                async with connection.transaction():
                    await connection.execute(sql.SQL(entry.read_text()))
                    await connection.execute(
                        "INSERT INTO ai.schema_migrations (version) VALUES (%s)", (entry.name,)
                    )
                applied.append(entry.name)
                log.info("migration_applied", version=entry.name)
        finally:
            await connection.execute("SELECT pg_advisory_unlock(%s)", (MIGRATION_LOCK_ID,))
    return applied


class VectorDimensionMismatchError(RuntimeError):
    pass


async def vector_dimensions(pool: AsyncConnectionPool) -> int | None:
    """The size of the stored vectors, or None if the table does not exist yet."""
    async with pool.connection() as connection:
        row = await (
            await connection.execute(
                "SELECT a.atttypmod FROM pg_attribute a "
                "WHERE a.attrelid = to_regclass('vectors.title_embedding') "
                "AND a.attname = 'embedding'"
            )
        ).fetchone()
    return int(row[0]) if row else None


async def ensure_vector_table(pool: AsyncConnectionPool, dimensions: int) -> None:
    """Create vectors.title_embedding for `dimensions`-sized vectors.

    Vectors from different models cannot be compared, so switching to a model with a
    different size needs a rebuild (`python -m app.cli rebuild-vectors`) and a backfill.
    The service refuses to start instead of silently mixing them.
    """
    existing = await vector_dimensions(pool)
    if existing is not None and existing != dimensions:
        raise VectorDimensionMismatchError(
            f"vectors.title_embedding stores {existing}-dimension vectors but "
            f"EMBEDDING_DIMENSIONS={dimensions}. Run `uv run python -m app.cli rebuild-vectors`."
        )
    statements: list[sql.SQL | sql.Composed] = [
        sql.SQL(
            """
            CREATE TABLE IF NOT EXISTS vectors.title_embedding (
                title_id     uuid NOT NULL,
                chunk_id     text NOT NULL,
                model        text NOT NULL,
                content      text NOT NULL,
                content_hash text NOT NULL,
                metadata     jsonb NOT NULL,
                embedding    vector({dimensions}) NOT NULL,
                -- Full-text over the name, cast and content (the embedding sees the content only).
                content_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english',
                    coalesce(metadata->>'name', '') || ' ' || coalesce(metadata->>'cast', '')
                    || ' ' || content)) STORED,
                updated_at   timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (title_id, chunk_id)
            )
            """
        ).format(dimensions=sql.Literal(dimensions)),
        # HNSW: approximate nearest neighbours by cosine distance (the `<=>` operator).
        sql.SQL(
            "CREATE INDEX IF NOT EXISTS title_embedding_hnsw_idx "
            "ON vectors.title_embedding USING hnsw (embedding vector_cosine_ops)"
        ),
        # Full-text half of hybrid search.
        sql.SQL(
            "CREATE INDEX IF NOT EXISTS title_embedding_tsv_idx "
            "ON vectors.title_embedding USING gin (content_tsv)"
        ),
        # Title-name half: trigram similarity, tolerant of typos (pg_trgm, migration 0002).
        sql.SQL(
            "CREATE INDEX IF NOT EXISTS title_embedding_name_trgm_idx "
            "ON vectors.title_embedding USING gin (lower(metadata->>'name') gin_trgm_ops)"
        ),
        # Editorial-guideline chunks, searched the same hybrid way (app/rag/guidelines.py).
        sql.SQL(
            """
            CREATE TABLE IF NOT EXISTS vectors.guideline_chunk (
                chunk_id     text PRIMARY KEY,
                doc          text NOT NULL,
                heading      text NOT NULL,
                model        text NOT NULL,
                content      text NOT NULL,
                content_hash text NOT NULL,
                embedding    vector({dimensions}) NOT NULL,
                content_tsv  tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
                updated_at   timestamptz NOT NULL DEFAULT now()
            )
            """
        ).format(dimensions=sql.Literal(dimensions)),
        sql.SQL(
            "CREATE INDEX IF NOT EXISTS guideline_chunk_tsv_idx "
            "ON vectors.guideline_chunk USING gin (content_tsv)"
        ),
    ]
    async with pool.connection() as connection, connection.transaction():
        for statement in statements:
            await connection.execute(statement)


async def drop_vector_table(pool: AsyncConnectionPool) -> None:
    """Delete all stored embeddings (they are derived data: a backfill recreates them)."""
    async with pool.connection() as connection:
        await connection.execute("DROP TABLE IF EXISTS vectors.title_embedding")
        await connection.execute("DROP TABLE IF EXISTS vectors.guideline_chunk")


async def register_prompts(pool: AsyncConnectionPool, prompts: list[tuple[str, str, str]]) -> None:
    """Store every (name, version, template) in ai.prompt_version. A published version never
    changes: a changed prompt must get a new version, so an existing row is kept as is."""
    async with pool.connection() as connection, connection.cursor() as cursor:
        await cursor.executemany(
            "INSERT INTO ai.prompt_version (name, version, template) VALUES (%s, %s, %s) "
            "ON CONFLICT (name, version) DO NOTHING",
            prompts,
        )
