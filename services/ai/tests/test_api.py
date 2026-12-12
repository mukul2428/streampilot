"""End-to-end tests of the HTTP API against a real Postgres + pgvector (Testcontainers).

The catalog is mocked with respx; embeddings use the deterministic fake model.
Needs Docker.
"""

from collections.abc import AsyncIterator, Iterator
from copy import deepcopy
from typing import Any

import httpx
import psycopg
import pytest
import respx
from testcontainers.community.postgres import PostgresContainer

from app.auth import Principal, Role, sign_internal_token
from app.config import Settings
from app.main import create_app
from app.services import Services

SECRET = "integration-test-secret-at-least-32-chars"
CATALOG = "http://catalog.test"


def title(
    n: int, type_: str, name: str, genres: list[str], tags: list[str], text: str
) -> dict[str, Any]:
    return {
        "id": f"00000000-0000-4000-8000-{n:012d}",
        "slug": name.lower().replace(" ", "-"),
        "type": type_,
        "name": name,
        "synopsis": text,
        "releaseYear": 2020 + n,
        "genres": genres,
        "moods": [],
        "tags": tags,
        "cast": [],
        "languages": ["en"],
        "maturityRating": "PG13",
    }


SPACE_STATION = title(
    1,
    "MOVIE",
    "Orbit Station",
    ["Sci-Fi"],
    ["space", "astronauts"],
    "Astronauts on a failing space station fight to get home.",
)
NIGHT_HEIST = title(
    2,
    "MOVIE",
    "Night Heist",
    ["Thriller", "Crime"],
    ["heist", "vault"],
    "A crew robs a bank vault during a city blackout.",
)
BAKE_OFF = title(
    3,
    "MOVIE",
    "Sugar Rush",
    ["Comedy"],
    ["baking", "family"],
    "Two rival bakers enter a family baking contest.",
)
GALAXY = title(
    4,
    "SERIES",
    "Galaxy Patrol",
    ["Sci-Fi", "Adventure"],
    ["space", "aliens"],
    "A patrol ship explores space and meets aliens.",
)


class FakeCatalog:
    """Serves GET /titles like the catalog: by type, two movies per page, cursor-paginated."""

    def __init__(self) -> None:
        self.titles = [SPACE_STATION, NIGHT_HEIST, BAKE_OFF, GALAXY]
        self.tokens: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.tokens.append(request.headers.get("x-internal-token", ""))
        of_type = [t for t in self.titles if t["type"] == request.url.params["type"]]
        start = int(request.url.params.get("cursor") or 0)
        page = of_type[start : start + 2]
        next_cursor = str(start + 2) if start + 2 < len(of_type) else None
        return httpx.Response(200, json={"items": deepcopy(page), "nextCursor": next_cursor})


def token(*roles: Role) -> dict[str, str]:
    principal = Principal(user_id="user-1", username="tester", roles=roles)
    return {"x-internal-token": sign_internal_token(principal, SECRET, issuer="streampilot-bff")}


VIEWER = token("viewer")
EDITOR = token("editor")
ADMIN = token("admin")


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    with PostgresContainer("pgvector/pgvector:pg16", driver=None) as postgres:
        url = postgres.get_connection_url()
        with psycopg.connect(url, autocommit=True) as connection:
            connection.execute("CREATE EXTENSION IF NOT EXISTS vector")
            connection.execute("CREATE SCHEMA IF NOT EXISTS ai")
            connection.execute("CREATE SCHEMA IF NOT EXISTS vectors")
        yield url


@pytest.fixture(scope="session")
def catalog() -> FakeCatalog:
    return FakeCatalog()


@pytest.fixture(scope="session")
async def client(database_url: str, catalog: FakeCatalog) -> AsyncIterator[httpx.AsyncClient]:
    settings = Settings.model_validate(
        {
            "database_url": database_url,
            "redis_url": "redis://localhost:6379/0",
            "internal_token_secret": SECRET,
            "catalog_url": CATALOG,
            "embedding_provider": "fake",
            "embedding_dimensions": 64,
        }
    )
    app = create_app(settings)
    with respx.mock(base_url=CATALOG, assert_all_called=False) as mock:
        mock.get("/titles").mock(side_effect=catalog.handler)
        async with app.router.lifespan_context(app):
            services: Services = app.state.services
            await services.backfill.run()
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://ai.test") as http:
                yield http


async def test_health(client: httpx.AsyncClient) -> None:
    assert (await client.get("/health/live")).json() == {"status": "ok"}
    ready = (await client.get("/health/ready")).json()
    assert ready == {"status": "ok", "embeddingModel": "fake:fake-hashed-bow", "embeddedTitles": 4}


async def test_requires_a_valid_internal_token(client: httpx.AsyncClient) -> None:
    missing = await client.post("/search/semantic", json={"query": "space"})
    assert missing.status_code == 401
    assert missing.json()["code"] == "UNAUTHENTICATED"
    forged = sign_internal_token(Principal("u", "u", ("admin",)), "another-secret-" + "x" * 32)
    wrong = await client.post(
        "/search/semantic", json={"query": "space"}, headers={"x-internal-token": forged}
    )
    assert wrong.status_code == 401


async def test_semantic_search_ranks_relevant_titles_first(client: httpx.AsyncClient) -> None:
    response = await client.post(
        "/search/semantic",
        json={"query": "space adventure with aliens", "limit": 3},
        headers=VIEWER,
    )
    assert response.status_code == 200
    body = response.json()
    items = body["items"]
    assert len(items) == 3
    assert items[0]["titleId"] == GALAXY["id"]
    assert set(items[0]["matchedBy"]) == {"VECTOR", "KEYWORD"}
    assert items[0]["why"] == "Matches Adventure, space, aliens"
    assert items[1]["titleId"] == SPACE_STATION["id"]
    assert body["model"] == "fake:fake-hashed-bow"


async def test_semantic_search_validates_input(client: httpx.AsyncClient) -> None:
    response = await client.post("/search/semantic", json={"query": ""}, headers=VIEWER)
    assert response.status_code == 400
    assert response.json()["details"][0]["field"] == "query"


async def test_similar_titles(client: httpx.AsyncClient) -> None:
    response = await client.get(f"/titles/{SPACE_STATION['id']}/similar?limit=2", headers=VIEWER)
    items = response.json()["items"]
    assert items[0]["titleId"] == GALAXY["id"]
    assert SPACE_STATION["id"] not in [item["titleId"] for item in items]
    unknown = await client.get(
        "/titles/00000000-0000-4000-8000-999999999999/similar", headers=VIEWER
    )
    assert unknown.json() == {"items": []}
    invalid = await client.get("/titles/not-a-uuid/similar", headers=VIEWER)
    assert invalid.status_code == 400


async def test_backfill_is_admin_only_and_incremental(
    client: httpx.AsyncClient, catalog: FakeCatalog
) -> None:
    assert (await client.post("/embed/backfill", headers=EDITOR)).status_code == 403

    unchanged = await client.post("/embed/backfill", headers=ADMIN)
    assert unchanged.json() == {"seen": 4, "embedded": 0, "unchanged": 4, "removed": 0}

    original = catalog.titles
    edited = deepcopy(NIGHT_HEIST)
    edited["synopsis"] = "A crew robs a casino."
    catalog.titles = [SPACE_STATION, edited, GALAXY]  # one changed, one unpublished
    try:
        changed = await client.post("/embed/backfill", headers=ADMIN)
        assert changed.json() == {"seen": 3, "embedded": 1, "unchanged": 2, "removed": 1}
    finally:
        catalog.titles = original
        await client.post("/embed/backfill", headers=ADMIN)

    # The service called the catalog as itself, with a valid internal token.
    assert all(t for t in catalog.tokens)


async def test_usage_reports_model_calls(client: httpx.AsyncClient) -> None:
    assert (await client.get("/usage", headers=VIEWER)).status_code == 403
    response = await client.get("/usage?days=1", headers=EDITOR)
    assert response.status_code == 200
    body = response.json()
    agents = {(row["agent"], row["operation"]) for row in body["rows"]}
    assert ("backfill", "embedding") in agents
    assert ("semantic_search", "embedding") in agents
    assert body["totalCostUsd"] == 0  # the fake model is free
