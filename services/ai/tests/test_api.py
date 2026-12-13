"""End-to-end tests of the HTTP API against a real Postgres + pgvector (Testcontainers).

The catalog is mocked with respx; embeddings use the deterministic fake model.
Needs Docker.
"""

from collections.abc import AsyncIterator
from copy import deepcopy

import httpx
import pytest
import respx

from app.auth import Principal, sign_internal_token
from app.main import create_app
from app.services import Services
from tests.support import (
    ADMIN,
    BAKE_OFF,
    CATALOG,
    EDITOR,
    GALAXY,
    NIGHT_HEIST,
    SECRET,
    SPACE_STATION,
    VIEWER,
    FakeCatalog,
    make_settings,
)


@pytest.fixture(scope="module")
def catalog() -> FakeCatalog:
    return FakeCatalog()


@pytest.fixture(scope="module")
async def client(database_url: str, catalog: FakeCatalog) -> AsyncIterator[httpx.AsyncClient]:
    settings = make_settings(
        database_url=database_url,
        redis_url="redis://localhost:6379/0",
        internal_token_secret=SECRET,
        catalog_url=CATALOG,
        embedding_provider="fake",
        embedding_dimensions=64,
        semantic_cache_ttl_sec=0,
    )
    app = create_app(settings)
    with respx.mock(base_url=CATALOG, assert_all_called=False) as mock:
        mock.route().mock(side_effect=catalog.handler)
        async with app.router.lifespan_context(app):
            services: Services = app.state.services
            await services.backfill.run()
            await services.guidelines.sync()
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


@pytest.mark.parametrize("query", ["Night Heist", "night heist", "Nigth Heist"])
async def test_a_typed_title_comes_first(client: httpx.AsyncClient, query: str) -> None:
    response = await client.post(
        "/search/semantic", json={"query": query, "limit": 3}, headers=VIEWER
    )
    first = response.json()["items"][0]
    assert first["titleId"] == NIGHT_HEIST["id"]
    assert "TITLE" in first["matchedBy"]
    assert first["why"] == "The title matches your search"
    assert first["score"] > 1  # strong title matches rank above every fused score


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
    assert body["cacheHitRate"] == 0
    assert body["totalSavedUsd"] == 0
    assert isinstance(body["guardrails"], list)


# ----- Phase 3 endpoints without a language model (LLM_PROVIDER=fake) ----------------------


async def test_copilot_is_unavailable_without_a_model(client: httpx.AsyncClient) -> None:
    response = await client.post("/copilot/chat", json={"message": "hi"}, headers=EDITOR)
    assert response.status_code == 503
    assert response.json()["code"] == "COPILOT_UNAVAILABLE"
    viewer = await client.post("/copilot/chat", json={"message": "hi"}, headers=VIEWER)
    assert viewer.status_code == 403


async def test_enrichment_needs_a_model(client: httpx.AsyncClient) -> None:
    response = await client.post(f"/enrich/{NIGHT_HEIST['id']}", headers=EDITOR)
    assert response.status_code == 503
    assert response.json()["code"] == "LLM_UNAVAILABLE"


async def test_moderation_runs_the_rules_without_a_model(
    client: httpx.AsyncClient, catalog: FakeCatalog
) -> None:
    risky = deepcopy(BAKE_OFF)
    risky["maturityRating"] = "U"
    risky["moods"] = ["dark"]
    risky["synopsis"] = "Two bakers, a murder, and a contest. Call 98765 43210 for tickets."
    catalog.titles = [*catalog.titles, risky | {"id": "00000000-0000-4000-8000-000000000099"}]
    try:
        response = await client.post(
            "/moderate/00000000-0000-4000-8000-000000000099", headers=EDITOR
        )
    finally:
        catalog.titles = catalog.titles[:-1]
    assert response.status_code == 200
    body = response.json()
    assert body["verdict"] == "BLOCK"  # personal data is never allowed
    assert body["modelChecked"] is False
    rules = {issue["rule"] for issue in body["issues"]}
    assert {"pii", "rating_check_2", "rating_check_3"} <= rules

    clean = await client.post(f"/moderate/{GALAXY['id']}", headers=EDITOR)
    assert clean.json()["verdict"] == "PASS"
    missing = await client.post("/moderate/00000000-0000-4000-8000-000000000123", headers=EDITOR)
    assert missing.status_code == 404
    assert missing.json()["code"] == "TITLE_NOT_FOUND"
    assert (await client.post(f"/moderate/{GALAXY['id']}", headers=VIEWER)).status_code == 403


async def test_guidelines_are_served(client: httpx.AsyncClient) -> None:
    listing = (await client.get("/guidelines", headers=VIEWER)).json()
    names = {doc["name"] for doc in listing["items"]}
    assert {"maturity-ratings", "metadata-style", "content-standards"} <= names
    one = (await client.get("/guidelines/maturity-ratings", headers=VIEWER)).json()
    assert one["title"] == "Maturity ratings"
    assert (await client.get("/guidelines/nope", headers=VIEWER)).status_code == 404
