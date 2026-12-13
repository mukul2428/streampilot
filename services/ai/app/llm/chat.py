"""Chat models behind one interface (LangChain chat models), selected by LLM_PROVIDER.

Model routing: small, cheap tasks (routing, classification, short explanations) use
LLM_MODEL_SMALL; generation and reasoning (metadata, copilot answers) use LLM_MODEL_LARGE.
Every call is recorded with tokens and cost (app/llm/usage.py).

LLM_PROVIDER=fake means "no language model": features that need one either fall back to
deterministic logic (search explanations, moderation rules) or report that they are
unavailable (the copilot). Tests inject scripted models instead.
"""

import time
from dataclasses import dataclass
from typing import Any, Literal

from langchain_core.language_models import BaseChatModel, LanguageModelInput
from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage
from langchain_core.runnables import Runnable

from app.config import Settings
from app.llm.cache import SemanticCache
from app.llm.embeddings import ConfigurationError
from app.llm.usage import ModelCall, UsageRecorder

Tier = Literal["small", "large"]
JsonRunnable = Runnable[LanguageModelInput, BaseMessage]


@dataclass(frozen=True)
class ModelSet:
    """The configured provider's small and large models, plus JSON-mode variants."""

    provider: str
    small: BaseChatModel
    large: BaseChatModel
    small_id: str
    large_id: str
    small_json: JsonRunnable
    large_json: JsonRunnable

    def model(self, tier: Tier) -> BaseChatModel:
        return self.small if tier == "small" else self.large

    def json_model(self, tier: Tier) -> JsonRunnable:
        return self.small_json if tier == "small" else self.large_json

    def model_id(self, tier: Tier) -> str:
        return self.small_id if tier == "small" else self.large_id


def _build(settings: Settings, model_id: str, *, json_mode: bool) -> BaseChatModel:
    """One chat model of the configured provider. Imports are local so each provider's
    library loads only when it is used."""
    match settings.llm_provider:
        case "ollama":
            from langchain_ollama import ChatOllama

            return ChatOllama(
                model=model_id,
                base_url=str(settings.ollama_base_url),
                temperature=0.2,
                num_ctx=8192,
                num_predict=1024,
                reasoning=False,  # no hidden "thinking" tokens: faster and cheaper
                keep_alive="30m",
                format="json" if json_mode else None,
            )
        case "openai":
            from langchain_openai import ChatOpenAI

            key = settings.openai_api_key.get_secret_value() if settings.openai_api_key else ""
            # Pydantic field aliases (model, api_key...) are not visible to mypy.
            return ChatOpenAI(  # type: ignore[call-arg]
                model=model_id,
                api_key=key,
                temperature=0.2,
                timeout=30,
                max_retries=2,
                max_completion_tokens=1024,
            )
        case "anthropic":
            from langchain_anthropic import ChatAnthropic

            key = (
                settings.anthropic_api_key.get_secret_value() if settings.anthropic_api_key else ""
            )
            return ChatAnthropic(  # type: ignore[call-arg]  # pydantic field aliases confuse mypy
                model=model_id,
                api_key=key,
                temperature=0.2,
                timeout=30,
                max_retries=2,
                max_tokens=1024,
            )
        case "bedrock":
            from langchain_aws import ChatBedrockConverse

            guardrail = (
                {
                    "guardrailIdentifier": settings.bedrock_guardrail_id,
                    "guardrailVersion": settings.bedrock_guardrail_version,
                    "trace": "enabled",
                }
                if settings.bedrock_guardrail_id
                else None
            )
            return ChatBedrockConverse(
                model_id=model_id,
                region_name=settings.aws_region,
                endpoint_url=str(settings.aws_endpoint_url) if settings.aws_endpoint_url else None,
                temperature=0.2,
                max_tokens=1024,
                guardrail_config=guardrail,
            )
        case "fake":
            raise ConfigurationError("LLM_PROVIDER=fake has no models")


def create_models(settings: Settings) -> ModelSet | None:
    """The provider's models, or None for LLM_PROVIDER=fake."""
    if settings.llm_provider == "fake":
        return None
    small_id = settings.llm_model_small or ""
    large_id = settings.llm_model_large or ""

    def json_variant(model_id: str) -> JsonRunnable:
        if settings.llm_provider == "ollama":
            return _build(settings, model_id, json_mode=True)
        model = _build(settings, model_id, json_mode=False)
        if settings.llm_provider == "openai":
            return model.bind(response_format={"type": "json_object"})
        return model  # Anthropic and Bedrock: the prompt asks for JSON, Pydantic checks it

    return ModelSet(
        provider=settings.llm_provider,
        small=_build(settings, small_id, json_mode=False),
        large=_build(settings, large_id, json_mode=False),
        small_id=small_id,
        large_id=large_id,
        small_json=json_variant(small_id),
        large_json=json_variant(large_id),
    )


def message_text(message: BaseMessage) -> str:
    """The text of a model reply (some providers return a list of content blocks)."""
    content: Any = message.content
    if isinstance(content, str):
        return content
    return "".join(
        block.get("text", "") if isinstance(block, dict) else str(block) for block in content
    )


def token_usage(message: BaseMessage) -> tuple[int, int]:
    usage = getattr(message, "usage_metadata", None) or {}
    return int(usage.get("input_tokens", 0)), int(usage.get("output_tokens", 0))


@dataclass(frozen=True)
class ChatReply:
    text: str
    input_tokens: int
    output_tokens: int
    cached: bool = False


class Chat:
    """The routed models plus usage recording and the semantic cache."""

    def __init__(
        self, models: ModelSet | None, usage: UsageRecorder, cache: SemanticCache | None = None
    ) -> None:
        self.models = models
        self._usage = usage
        self._cache = cache

    @property
    def available(self) -> bool:
        return self.models is not None

    def require(self) -> ModelSet:
        if self.models is None:
            raise ConfigurationError("No language model configured (LLM_PROVIDER=fake)")
        return self.models

    async def complete(
        self,
        system: str,
        user: str,
        *,
        tier: Tier,
        agent: str,
        prompt_version: str,
        json_output: bool = False,
        cache: bool = False,
    ) -> ChatReply:
        """One system + user exchange. With `cache`, a near-identical earlier question
        (same prompt version) is answered from the semantic cache instead of the model."""
        models = self.require()
        if cache and self._cache is not None:
            hit = await self._cache.lookup(prompt_version, user)
            if hit is not None:
                await self.record_cache_hit(
                    tier=tier, agent=agent, prompt_version=prompt_version, saved_usd=hit.cost_usd
                )
                return ChatReply(hit.text, 0, 0, cached=True)

        runnable = models.json_model(tier) if json_output else models.model(tier)
        started = time.perf_counter()
        message = await runnable.ainvoke([SystemMessage(system), HumanMessage(user)])
        text = message_text(message)
        cost = await self.record(
            message,
            tier=tier,
            agent=agent,
            prompt_version=prompt_version,
            started=started,
            input_preview=user,
        )
        if cache and self._cache is not None:
            await self._cache.store(prompt_version, user, text, cost)
        input_tokens, output_tokens = token_usage(message)
        return ChatReply(text, input_tokens, output_tokens)

    async def record(
        self,
        message: BaseMessage,
        *,
        tier: Tier,
        agent: str,
        prompt_version: str,
        started: float,
        input_preview: str = "",
        trace_id: str | None = None,
    ) -> float:
        """Record a finished model call (the agents use this too, since they stream)."""
        models = self.require()
        input_tokens, output_tokens = token_usage(message)
        return await self._usage.record(
            ModelCall(
                agent=agent,
                operation="chat",
                provider=models.provider,
                model=models.model_id(tier),
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                latency_ms=round((time.perf_counter() - started) * 1000),
                prompt_version=prompt_version,
                trace_id=trace_id,
                input_preview=input_preview[:500],
                output_preview=message_text(message)[:500],
            )
        )

    async def record_cache_hit(
        self, *, tier: Tier, agent: str, prompt_version: str, saved_usd: float
    ) -> None:
        models = self.require()
        await self._usage.record(
            ModelCall(
                agent=agent,
                operation="chat",
                provider=models.provider,
                model=models.model_id(tier),
                input_tokens=0,
                latency_ms=0,
                prompt_version=prompt_version,
                cache_hit=True,
                saved_usd=saved_usd,
            )
        )
