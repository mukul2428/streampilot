"""Chat models behind one interface, selected by LLM_PROVIDER, with model routing:
small/cheap tasks (short explanations, tagging) use LLM_MODEL_SMALL, generation and
reasoning use LLM_MODEL_LARGE. Every call is recorded with tokens and cost.

LLM_PROVIDER=fake means "no language model": features that would call one fall back to
deterministic logic (see app/rag/explain.py), so the service works offline.
"""

import time
from dataclasses import dataclass
from typing import Literal, Protocol

import anyio

from app.config import Settings
from app.llm.embeddings import ConfigurationError
from app.llm.usage import ModelCall, UsageRecorder

Tier = Literal["small", "large"]


@dataclass(frozen=True)
class ChatReply:
    text: str
    input_tokens: int
    output_tokens: int


class ChatModel(Protocol):
    provider: str

    async def complete(
        self, model: str, system: str, user: str, *, max_tokens: int, json_output: bool
    ) -> ChatReply: ...


class OpenAIChatModel:
    provider = "openai"

    def __init__(self, api_key: str) -> None:
        from openai import AsyncOpenAI

        self._client = AsyncOpenAI(api_key=api_key, timeout=20, max_retries=2)

    async def complete(
        self, model: str, system: str, user: str, *, max_tokens: int, json_output: bool
    ) -> ChatReply:
        response = await self._client.chat.completions.create(
            model=model,
            messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
            max_completion_tokens=max_tokens,
            response_format={"type": "json_object"} if json_output else {"type": "text"},
        )
        usage = response.usage
        return ChatReply(
            text=response.choices[0].message.content or "",
            input_tokens=usage.prompt_tokens if usage else 0,
            output_tokens=usage.completion_tokens if usage else 0,
        )


class BedrockChatModel:
    """Bedrock's Converse API: one request shape for every model family on Bedrock."""

    provider = "bedrock"

    def __init__(self, region: str, endpoint_url: str | None) -> None:
        import boto3

        self._client = boto3.client(
            "bedrock-runtime", region_name=region, endpoint_url=endpoint_url
        )

    async def complete(
        self, model: str, system: str, user: str, *, max_tokens: int, json_output: bool
    ) -> ChatReply:
        def call() -> ChatReply:
            response = self._client.converse(
                modelId=model,
                system=[{"text": system}],
                messages=[{"role": "user", "content": [{"text": user}]}],
                inferenceConfig={"maxTokens": max_tokens, "temperature": 0.2},
            )
            content = response["output"].get("message", {}).get("content", [])
            text = "".join(block.get("text", "") for block in content)
            usage = response["usage"]
            return ChatReply(text, usage["inputTokens"], usage["outputTokens"])

        return await anyio.to_thread.run_sync(call)


def create_chat_model(settings: Settings) -> ChatModel | None:
    match settings.llm_provider:
        case "fake":
            return None
        case "openai":
            api_key = settings.openai_api_key.get_secret_value() if settings.openai_api_key else ""
            return OpenAIChatModel(api_key)
        case "bedrock":
            endpoint = str(settings.aws_endpoint_url) if settings.aws_endpoint_url else None
            return BedrockChatModel(settings.aws_region, endpoint)
        case "anthropic":
            raise ConfigurationError(
                "LLM_PROVIDER=anthropic is planned for Phase 3; use bedrock, openai or fake"
            )


class Chat:
    """The routed chat model plus usage recording. `available` is False when LLM_PROVIDER=fake."""

    def __init__(self, model: ChatModel | None, settings: Settings, usage: UsageRecorder) -> None:
        self._model = model
        self._models: dict[Tier, str] = {
            "small": settings.llm_model_small or "",
            "large": settings.llm_model_large or "",
        }
        self._usage = usage

    @property
    def available(self) -> bool:
        return self._model is not None

    async def complete(
        self,
        system: str,
        user: str,
        *,
        tier: Tier,
        agent: str,
        prompt_version: str,
        max_tokens: int = 400,
        json_output: bool = False,
    ) -> ChatReply:
        if self._model is None:
            raise ConfigurationError("No language model configured (LLM_PROVIDER=fake)")
        model = self._models[tier]
        started = time.perf_counter()
        reply = await self._model.complete(
            model, system, user, max_tokens=max_tokens, json_output=json_output
        )
        await self._usage.record(
            ModelCall(
                agent=agent,
                operation="chat",
                provider=self._model.provider,
                model=model,
                input_tokens=reply.input_tokens,
                output_tokens=reply.output_tokens,
                latency_ms=round((time.perf_counter() - started) * 1000),
                prompt_version=prompt_version,
                input_preview=user[:500],
                output_preview=reply.text[:500],
            )
        )
        return reply
