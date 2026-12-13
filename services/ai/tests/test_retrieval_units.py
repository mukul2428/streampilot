"""Unit tests for the pure parts of retrieval: fusion, documents, tsquery, explanations."""

import json

import numpy as np
import pytest
from langchain_core.messages import AIMessage
from pydantic import SecretStr

from app.config import Settings
from app.llm.chat import Chat, create_models, message_text
from app.llm.embeddings import ConfigurationError, FakeEmbeddingModel
from app.llm.prices import PriceTable
from app.llm.usage import ModelCall
from app.rag.documents import CatalogTitle, build_document, document_text
from app.rag.explain import Explainer, ExplainItem, heuristic_reason
from app.rag.fusion import reciprocal_rank_fusion
from app.rag.store import keyword_tsquery
from tests.support import make_settings, scripted_models

TITLE = {
    "id": "6f1d7a52-0000-4000-8000-000000000001",
    "slug": "night-heist",
    "type": "MOVIE",
    "name": "Night Heist",
    "synopsis": "A crew robs a vault on a moving train.",
    "releaseYear": 2021,
    "genres": ["Thriller", "Crime"],
    "moods": ["Tense"],
    "tags": ["heist", "trains"],
    "cast": [{"name": "Ada Stone", "role": "Lead"}],
    "languages": ["en"],
    "maturityRating": "PG13",
}


def test_rrf_rewards_items_found_by_both_lists() -> None:
    fused = reciprocal_rank_fusion({"VECTOR": ["a", "b", "c"], "KEYWORD": ["c", "d"]})
    assert [result.id for result in fused] == ["c", "a", "b", "d"]
    assert fused[0].sources == ["VECTOR", "KEYWORD"]
    assert fused[0].score == pytest.approx(1 / 63 + 1 / 61)


def test_rrf_merges_three_lists() -> None:
    fused = reciprocal_rank_fusion({"TITLE": ["t"], "VECTOR": ["t", "a"], "KEYWORD": ["a"]})
    assert [result.id for result in fused] == ["t", "a"]
    assert fused[0].sources == ["TITLE", "VECTOR"]


def test_rrf_breaks_ties_by_the_first_list() -> None:
    fused = reciprocal_rank_fusion({"VECTOR": ["a"], "KEYWORD": ["b"]})
    assert [result.id for result in fused] == ["a", "b"]


def test_document_text_and_hash() -> None:
    title = CatalogTitle.from_api(TITLE)
    text = document_text(title)
    assert text.startswith("Movie.\nGenres: Thriller, Crime.")
    assert "Night Heist" not in text  # names live in the full-text index only
    assert "Ada Stone" not in text
    same = build_document(title, "fake:m1")
    assert same.content_hash == build_document(title, "fake:m1").content_hash
    # A different model must re-embed even though the text is the same.
    assert same.content_hash != build_document(title, "fake:m2").content_hash
    assert same.metadata["genres"] == ["Thriller", "Crime"]
    renamed = CatalogTitle.from_api({**TITLE, "name": "Day Heist"})
    assert build_document(renamed, "fake:m1").content_hash != same.content_hash


def test_keyword_tsquery_keeps_only_safe_words() -> None:
    assert keyword_tsquery("Dark heist, in SPACE!") == "dark | heist | space"
    assert keyword_tsquery("something scary to watch") == "scary | horror"
    assert keyword_tsquery("'); DROP TABLE x; --") == "drop | table | x"
    assert keyword_tsquery("!!!") == ""


def test_heuristic_reason_names_shared_facets() -> None:
    metadata = build_document(CatalogTitle.from_api(TITLE), "m").metadata
    item = ExplainItem(TITLE["id"], metadata, ["VECTOR"])  # type: ignore[arg-type]
    assert (
        heuristic_reason("tense thrillers about a heist", item) == "Matches Thriller, Tense, heist"
    )
    assert heuristic_reason("something cozy", item).startswith("Close in meaning")
    named = ExplainItem("x", {"name": "Glass Heists"}, ["KEYWORD"])
    assert heuristic_reason("heist", named) == "The title matches your search"
    scary = ExplainItem("x", {"genres": ["Horror"]}, ["VECTOR"])
    assert heuristic_reason("something scary", scary) == "Matches Horror"
    keyword_item = ExplainItem("x", {}, ["KEYWORD"])
    assert (
        heuristic_reason("vault", keyword_item) == "Its description mentions words from your search"
    )


async def test_fake_embeddings_are_normalized_and_meaningful() -> None:
    model = FakeEmbeddingModel(64)
    result = await model.embed_documents(["space heist", "space heist thriller", "cooking show"])
    vectors = result.vectors
    assert all(np.isclose(np.linalg.norm(vector), 1.0) for vector in vectors)
    assert float(vectors[0] @ vectors[1]) > float(vectors[0] @ vectors[2])
    assert result.input_tokens > 0


def test_prices() -> None:
    prices = PriceTable('{"my-model": {"input": 1.0, "output": 2.0}}')
    assert prices.cost_usd("openai", "text-embedding-3-small", 1_000_000, 0) == pytest.approx(0.02)
    assert prices.cost_usd("bedrock", "my-model", 500_000, 500_000) == pytest.approx(1.5)
    assert prices.cost_usd("local", "anything", 10_000, 0) == 0
    assert prices.cost_usd("ollama", "qwen3:4b-instruct", 10_000, 500) == 0
    assert prices.cost_usd("openai", "unknown-model", 10_000, 0) == 0


class StubUsage:
    def __init__(self) -> None:
        self.calls: list[ModelCall] = []

    async def record(self, call: ModelCall) -> float:
        self.calls.append(call)
        return 0.0


def chat_settings() -> Settings:
    return make_settings(
        database_url="postgresql://u:p@localhost/ai",
        redis_url="redis://localhost:6379/0",
        internal_token_secret="x" * 32,
        catalog_url="http://localhost:4001",
        llm_model_small="small-model",
        llm_model_large="large-model",
    )


def stub_chat(text: str, usage: StubUsage) -> Chat:
    return Chat(scripted_models(lambda _: AIMessage(text)), usage)  # type: ignore[arg-type]


async def test_explainer_uses_the_model_and_keeps_only_known_ids() -> None:
    reply = json.dumps({"a": "  Fits the tense mood.  ", "zzz": "not asked", "b": 3})
    usage = StubUsage()
    items = [ExplainItem("a", {"genres": ["Drama"]}, ["VECTOR"]), ExplainItem("b", {}, ["VECTOR"])]
    reasons = await Explainer(stub_chat(reply, usage)).explain("tense drama", items)
    assert reasons["a"] == "Fits the tense mood."
    assert reasons["b"].startswith("Close in meaning")  # invalid model output: heuristic kept
    assert "zzz" not in reasons
    (call,) = usage.calls
    assert call.prompt_version == "why_matched.v1"
    assert call.model == "scripted-small"
    assert (call.input_tokens, call.output_tokens) == (50, 10)


async def test_explainer_falls_back_when_the_model_returns_garbage() -> None:
    chat = stub_chat("not json", StubUsage())
    reasons = await Explainer(chat).explain("drama", [ExplainItem("a", {}, ["KEYWORD"])])
    assert reasons == {"a": "Its description mentions words from your search"}


async def test_without_a_model_chat_is_unavailable() -> None:
    settings = chat_settings()
    assert create_models(settings) is None
    chat = Chat(None, StubUsage())  # type: ignore[arg-type]
    assert not chat.available
    with pytest.raises(ConfigurationError):
        await chat.complete("s", "u", tier="small", agent="t", prompt_version="v")


@pytest.mark.parametrize("provider", ["ollama", "openai", "anthropic", "bedrock"])
def test_every_provider_builds_small_and_large_models(provider: str) -> None:
    settings = chat_settings().model_copy(
        update={
            "llm_provider": provider,
            "openai_api_key": SecretStr("sk-test"),
            "anthropic_api_key": SecretStr("test"),
        }
    )
    models = create_models(settings)
    assert models is not None
    assert models.provider == provider
    assert models.model_id("small") == "small-model"
    assert models.model_id("large") == "large-model"


def test_message_text_joins_content_blocks() -> None:
    blocks = AIMessage(
        content=[{"type": "text", "text": "Hello "}, {"type": "text", "text": "there"}]
    )
    assert message_text(blocks) == "Hello there"
    assert message_text(AIMessage("plain")) == "plain"
