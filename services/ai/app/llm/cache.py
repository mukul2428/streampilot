"""Semantic cache: reuse an answer when a new question means the same as an earlier one.

Exact-match caching misses "top errors this week?" vs "what are this week's top errors".
Here each question is embedded; if a cached question with the same prompt version has
cosine similarity >= 0.95, its answer is returned and the model is not called.

Storage: one Redis list per prompt version, newest first, capped at `max_entries`, with a
TTL so answers about changing data (analytics) expire. A linear scan of a few hundred
vectors takes well under a millisecond with numpy, so no vector index is needed here.

The cache must never break a request: Redis errors are logged and count as a miss.
"""

import base64
import json
import re
import time
from dataclasses import dataclass

import numpy as np
import structlog
from redis.asyncio import Redis

from app.llm.embeddings import Embedder, Vector

log = structlog.get_logger(__name__)

KEY_PREFIX = "sp:ai:semcache:"


@dataclass(frozen=True)
class CacheHit:
    text: str
    cost_usd: float  # what the original answer cost: the saving
    similarity: float


def normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().lower())


class SemanticCache:
    def __init__(
        self,
        redis: Redis,
        embedder: Embedder,
        *,
        ttl_sec: int,
        threshold: float = 0.95,
        max_entries: int = 500,
    ) -> None:
        self._redis = redis
        self._embedder = embedder
        self._ttl_sec = ttl_sec
        self._threshold = threshold
        self._max_entries = max_entries
        self._recent: dict[str, Vector] = {}  # avoids embedding the same text twice in a row

    async def _vector(self, text: str) -> Vector:
        key = normalize(text)
        if key not in self._recent:
            if len(self._recent) > 256:
                self._recent.clear()
            self._recent[key] = await self._embedder.query(key, agent="semantic_cache")
        return self._recent[key]

    async def lookup(self, prompt_version: str, prompt: str) -> CacheHit | None:
        if self._ttl_sec <= 0:
            return None
        try:
            vector = await self._vector(prompt)
            entries = await self._redis.lrange(KEY_PREFIX + prompt_version, 0, -1)
        except Exception as error:
            log.warning("semantic_cache_unavailable", error=str(error))
            return None
        best: CacheHit | None = None
        for raw in entries:
            entry = json.loads(raw)
            cached = np.frombuffer(base64.b64decode(entry["v"]), dtype=np.float32)
            if cached.shape != vector.shape:
                continue  # stored by a different embedding model
            similarity = float(cached @ vector)  # both are unit length: dot = cosine
            if similarity >= self._threshold and (best is None or similarity > best.similarity):
                best = CacheHit(entry["text"], float(entry["cost"]), similarity)
        return best

    async def store(self, prompt_version: str, prompt: str, text: str, cost_usd: float) -> None:
        if self._ttl_sec <= 0:
            return
        try:
            vector = await self._vector(prompt)
            entry = json.dumps(
                {
                    "v": base64.b64encode(vector.astype(np.float32).tobytes()).decode(),
                    "text": text,
                    "cost": cost_usd,
                    "at": int(time.time()),
                }
            )
            key = KEY_PREFIX + prompt_version
            async with self._redis.pipeline(transaction=True) as pipe:
                pipe.lpush(key, entry)
                pipe.ltrim(key, 0, self._max_entries - 1)
                pipe.expire(key, self._ttl_sec)
                await pipe.execute()
        except Exception as error:
            log.warning("semantic_cache_store_failed", error=str(error))
