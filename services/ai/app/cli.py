"""Operational commands: `uv run python -m app.cli migrate | backfill | rebuild-vectors`."""

import argparse
import asyncio
import json

from app.config import get_settings
from app.db.database import drop_vector_table, ensure_vector_table, open_pool, run_migrations
from app.log_config import configure_logging
from app.services import build_services


async def migrate() -> None:
    settings = get_settings()
    pool = await open_pool(str(settings.database_url), 2)
    try:
        applied = await run_migrations(pool)
        await ensure_vector_table(pool, settings.embedding_dimensions)
        print(json.dumps({"applied": applied}))
    finally:
        await pool.close()


async def rebuild_vectors() -> None:
    """Drop the embeddings (e.g. after changing the embedding model's size), then backfill."""
    settings = get_settings()
    pool = await open_pool(str(settings.database_url), 2)
    try:
        await drop_vector_table(pool)
    finally:
        await pool.close()
    await backfill()


async def backfill() -> None:
    services = await build_services(get_settings())
    try:
        report = await services.backfill.run()
        print(json.dumps(report.__dict__))
    finally:
        await services.close()


COMMANDS = {"migrate": migrate, "backfill": backfill, "rebuild-vectors": rebuild_vectors}


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m app.cli")
    parser.add_argument("command", choices=sorted(COMMANDS))
    args = parser.parse_args()
    settings = get_settings()
    configure_logging(settings.service_name, settings.log_level)
    asyncio.run(COMMANDS[args.command]())


if __name__ == "__main__":
    main()
