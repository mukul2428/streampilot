"""Embedding models behind one interface, selected by EMBEDDING_PROVIDER.

- local:   an open model run on this machine with ONNX (fastembed). No account, no cost.
- bedrock: Amazon Titan Text Embeddings V2 (the spec's default in AWS).
- openai:  text-embedding-3-small / -large.
- fake:    deterministic hashed bag-of-words, for tests and offline work.

Documents and queries are embedded separately because some models (BGE) expect a
different prefix for a search query than for the text being searched.
"""

import hashlib
import json
import math
import re
import time
from dataclasses import dataclass
from typing import Any, Protocol

import anyio
import numpy as np
from numpy.typing import NDArray

from app.config import Settings
from app.llm.usage import ModelCall, UsageRecorder

Vector = NDArray[np.float32]


@dataclass(frozen=True)
class Embeddings:
    vectors: list[Vector]
    input_tokens: int


class EmbeddingModel(Protocol):
    provider: str
    model: str
    dimensions: int

    async def embed_documents(self, texts: list[str]) -> Embeddings: ...

    async def embed_query(self, text: str) -> Embeddings: ...


class ConfigurationError(RuntimeError):
    pass


def normalize(vector: NDArray[Any]) -> Vector:
    array = np.asarray(vector, dtype=np.float32)
    norm = float(np.linalg.norm(array))
    return (array / norm).astype(np.float32) if norm > 0 else array


def estimate_tokens(texts: list[str]) -> int:
    """Rough count (about 4 characters per token) where the model does not report usage."""
    return sum(max(1, math.ceil(len(text) / 4)) for text in texts)


WORD = re.compile(r"[a-z0-9]+")


class FakeEmbeddingModel:
    """Each word adds 1 at a position chosen by hashing it: texts sharing words end up close.
    Deterministic and instant, so tests can assert on search results."""

    provider = "fake"

    def __init__(self, dimensions: int, model: str = "fake-hashed-bow") -> None:
        self.dimensions = dimensions
        self.model = model

    def _vector(self, text: str) -> Vector:
        vector = np.zeros(self.dimensions, dtype=np.float32)
        for word in WORD.findall(text.lower()):
            digest = hashlib.sha256(word.encode()).digest()
            vector[int.from_bytes(digest[:4], "big") % self.dimensions] += 1.0
        return normalize(vector)

    async def embed_documents(self, texts: list[str]) -> Embeddings:
        return Embeddings([self._vector(text) for text in texts], estimate_tokens(texts))

    async def embed_query(self, text: str) -> Embeddings:
        return await self.embed_documents([text])


class LocalEmbeddingModel:
    """fastembed (ONNX Runtime) on the CPU. The model downloads once (~70 MB for
    BAAI/bge-small-en-v1.5) into the fastembed cache, then works offline."""

    provider = "local"

    def __init__(self, model: str, dimensions: int) -> None:
        from fastembed import TextEmbedding

        native = next(
            (m["dim"] for m in TextEmbedding.list_supported_models() if m["model"] == model),
            None,
        )
        if native is None:
            raise ConfigurationError(f"fastembed does not support EMBEDDING_MODEL={model}")
        if native != dimensions:
            raise ConfigurationError(
                f"{model} produces {native}-dimension vectors; set EMBEDDING_DIMENSIONS={native}"
            )
        self.model = model
        self.dimensions = dimensions
        # lazy_load: the download happens on first use, not when the service starts.
        self._encoder = TextEmbedding(model_name=model, lazy_load=True)

    async def embed_documents(self, texts: list[str]) -> Embeddings:
        vectors = await anyio.to_thread.run_sync(
            lambda: [normalize(v) for v in self._encoder.passage_embed(texts)]
        )
        return Embeddings(vectors, estimate_tokens(texts))

    async def embed_query(self, text: str) -> Embeddings:
        vectors = await anyio.to_thread.run_sync(
            lambda: [normalize(v) for v in self._encoder.query_embed(text)]
        )
        return Embeddings(vectors, estimate_tokens([text]))


class OpenAIEmbeddingModel:
    provider = "openai"

    def __init__(self, model: str, dimensions: int, api_key: str) -> None:
        from openai import AsyncOpenAI

        self.model = model
        self.dimensions = dimensions
        self._client = AsyncOpenAI(api_key=api_key, timeout=20, max_retries=2)

    async def embed_documents(self, texts: list[str]) -> Embeddings:
        response = await self._client.embeddings.create(
            model=self.model, input=texts, dimensions=self.dimensions
        )
        vectors = [normalize(np.array(item.embedding)) for item in response.data]
        return Embeddings(vectors, response.usage.prompt_tokens)

    async def embed_query(self, text: str) -> Embeddings:
        return await self.embed_documents([text])


class BedrockEmbeddingModel:
    """Titan Text Embeddings V2 takes one text per request; sizes 256, 512 or 1024."""

    provider = "bedrock"

    def __init__(self, model: str, dimensions: int, region: str, endpoint_url: str | None) -> None:
        import boto3

        if dimensions not in (256, 512, 1024):
            raise ConfigurationError("Titan V2 supports EMBEDDING_DIMENSIONS of 256, 512 or 1024")
        self.model = model
        self.dimensions = dimensions
        self._client = boto3.client(
            "bedrock-runtime", region_name=region, endpoint_url=endpoint_url
        )

    def _embed_one(self, text: str) -> tuple[Vector, int]:
        response = self._client.invoke_model(
            modelId=self.model,
            body=json.dumps({"inputText": text, "dimensions": self.dimensions, "normalize": True}),
        )
        body = json.loads(response["body"].read())
        return normalize(np.array(body["embedding"])), int(body["inputTextTokenCount"])

    async def embed_documents(self, texts: list[str]) -> Embeddings:
        results = [await anyio.to_thread.run_sync(self._embed_one, text) for text in texts]
        return Embeddings([vector for vector, _ in results], sum(tokens for _, tokens in results))

    async def embed_query(self, text: str) -> Embeddings:
        return await self.embed_documents([text])


def create_embedding_model(settings: Settings) -> EmbeddingModel:
    dimensions = settings.embedding_dimensions
    match settings.embedding_provider:
        case "fake":
            return FakeEmbeddingModel(dimensions)
        case "local":
            return LocalEmbeddingModel(settings.embedding_model or "", dimensions)
        case "openai":
            api_key = settings.openai_api_key.get_secret_value() if settings.openai_api_key else ""
            return OpenAIEmbeddingModel(settings.embedding_model or "", dimensions, api_key)
        case "bedrock":
            endpoint = str(settings.aws_endpoint_url) if settings.aws_endpoint_url else None
            return BedrockEmbeddingModel(
                settings.embedding_model or "", dimensions, settings.aws_region, endpoint
            )


class Embedder:
    """The embedding model plus usage recording: what the rest of the service uses."""

    def __init__(self, model: EmbeddingModel, usage: UsageRecorder) -> None:
        self.model = model
        self._usage = usage

    @property
    def model_id(self) -> str:
        return f"{self.model.provider}:{self.model.model}"

    async def warm_up(self) -> None:
        """Load the model now (a local model loads lazily, taking a few seconds), so the first
        user search after a restart is not the one that waits. Not recorded as usage."""
        await self.model.embed_query("warm up")

    async def documents(self, texts: list[str], *, agent: str) -> list[Vector]:
        started = time.perf_counter()
        result = await self.model.embed_documents(texts)
        await self._record(agent, result.input_tokens, started, f"{len(texts)} documents")
        return result.vectors

    async def query(self, text: str, *, agent: str) -> Vector:
        started = time.perf_counter()
        result = await self.model.embed_query(text)
        await self._record(agent, result.input_tokens, started, text)
        return result.vectors[0]

    async def _record(self, agent: str, tokens: int, started: float, preview: str) -> None:
        await self._usage.record(
            ModelCall(
                agent=agent,
                operation="embedding",
                provider=self.model.provider,
                model=self.model.model,
                input_tokens=tokens,
                latency_ms=round((time.perf_counter() - started) * 1000),
                input_preview=preview[:200],
            )
        )
