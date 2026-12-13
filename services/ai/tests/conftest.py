"""Fixtures shared by the integration tests: one Postgres + pgvector container per run."""

from collections.abc import Iterator

import psycopg
import pytest
from testcontainers.community.postgres import PostgresContainer


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    with PostgresContainer("pgvector/pgvector:pg16", driver=None) as postgres:
        url = postgres.get_connection_url()
        with psycopg.connect(url, autocommit=True) as connection:
            connection.execute("CREATE EXTENSION IF NOT EXISTS vector")
            connection.execute("CREATE SCHEMA IF NOT EXISTS ai")
            connection.execute("CREATE SCHEMA IF NOT EXISTS vectors")
        yield url
