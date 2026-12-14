"""Service configuration, validated from environment variables at startup.

The service refuses to start with a bad configuration (wrong provider name,
missing model id, missing API key) instead of failing on the first request.
"""

from functools import lru_cache
from pathlib import Path
from typing import Literal, Self

from pydantic import AnyHttpUrl, Field, PostgresDsn, RedisDsn, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# ollama = an open model served on this machine by Ollama (free, offline); see ADR 0008.
LlmProvider = Literal["ollama", "bedrock", "openai", "anthropic", "fake"]
# local = an open embedding model run on this machine (ONNX, no account, no cost); see ADR 0007.
EmbeddingProvider = Literal["bedrock", "openai", "local", "fake"]


def _repo_guidelines_dir() -> Path:
    """docs/editorial-guidelines in a checkout of the repo (images set GUIDELINES_DIR instead)."""
    return Path(__file__).resolve().parents[3] / "docs" / "editorial-guidelines"


class Settings(BaseSettings):
    """Every field maps to the upper-case env var of the same name, e.g. LLM_PROVIDER."""

    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", env_ignore_empty=True, extra="ignore"
    )

    service_name: str = "ai"
    environment: Literal["development", "test", "production"] = "development"
    port: int = Field(default=8000, ge=1, le=65535)
    log_level: Literal["critical", "error", "warning", "info", "debug"] = "info"

    database_url: PostgresDsn
    redis_url: RedisDsn
    db_pool_max: int = Field(default=10, ge=1, le=100)

    # Model ids come from the environment, never from code: they change per region and over time.
    llm_provider: LlmProvider = "fake"
    llm_model_large: str | None = None
    llm_model_small: str | None = None

    embedding_provider: EmbeddingProvider = "fake"
    embedding_model: str | None = None
    embedding_dimensions: int = Field(default=1024, gt=0, le=4096)

    ollama_base_url: AnyHttpUrl = AnyHttpUrl("http://localhost:11434")
    # Bedrock Guardrails (content filters, denied topics) applied to every Bedrock call when set.
    bedrock_guardrail_id: str | None = None
    bedrock_guardrail_version: str = "DRAFT"

    aws_region: str = "us-east-1"
    aws_endpoint_url: AnyHttpUrl | None = None

    # Jobs from the content-approval workflow (enrichment, moderation) and TitlePublished
    # re-embedding arrive on this SQS queue; results go to the EventBridge bus. Unset: no jobs.
    ai_jobs_queue_url: AnyHttpUrl | None = None
    event_bus_name: str = "streampilot"
    # Static keys for LocalStack only. On AWS leave them unset: the task role is used.
    aws_access_key_id: str | None = None
    aws_secret_access_key: SecretStr | None = None

    openai_api_key: SecretStr | None = None
    anthropic_api_key: SecretStr | None = None

    # Extra prices (USD per 1M tokens) for model ids not in app/llm/prices.py, as JSON:
    # {"model-id": {"input": 0.25, "output": 1.25}}
    model_prices_json: str | None = None

    # Optional LLM tracing, off unless all three are set.
    # Calls are logged to ai.llm_call either way.
    langfuse_public_key: str | None = None
    langfuse_secret_key: SecretStr | None = None
    langfuse_host: AnyHttpUrl | None = None

    # Service-to-service calls: the BFF calls this service, this service calls the catalog.
    internal_token_secret: SecretStr = Field(min_length=32)
    catalog_url: AnyHttpUrl

    # Embed new and changed published titles when the service starts (handy locally).
    embed_backfill_on_start: bool = False

    # Semantic cache: answers to near-identical questions are reused for this long (0 = off).
    semantic_cache_ttl_sec: int = Field(default=600, ge=0, le=86_400)
    semantic_cache_threshold: float = Field(default=0.95, gt=0.5, le=1.0)

    # Copilot limits.
    copilot_max_tool_calls: int = Field(default=6, ge=1, le=20)
    tool_timeout_sec: float = Field(default=15, gt=0, le=120)
    max_input_chars: int = Field(default=2000, ge=100, le=20_000)
    # Ask the small model whether a message is a prompt-injection attempt (after the rules).
    guardrail_classifier: bool = True

    # Editorial guidelines used by retrieval (moderation, metadata, copilot).
    guidelines_dir: Path = Field(default_factory=_repo_guidelines_dir)

    otel_exporter_otlp_endpoint: AnyHttpUrl | None = None

    @property
    def langfuse_enabled(self) -> bool:
        return bool(self.langfuse_public_key and self.langfuse_secret_key and self.langfuse_host)

    @model_validator(mode="after")
    def check_provider_settings(self) -> Self:
        problems: list[str] = []
        missing_models = not self.llm_model_large or not self.llm_model_small
        if self.llm_provider != "fake" and missing_models:
            problems.append(
                f"LLM_MODEL_LARGE and LLM_MODEL_SMALL are required when "
                f"LLM_PROVIDER={self.llm_provider}"
            )
        if self.embedding_provider != "fake" and not self.embedding_model:
            problems.append(
                f"EMBEDDING_MODEL is required when EMBEDDING_PROVIDER={self.embedding_provider}"
            )
        uses_openai = "openai" in (self.llm_provider, self.embedding_provider)
        if uses_openai and self.openai_api_key is None:
            problems.append("OPENAI_API_KEY is required when a provider is openai")
        if self.llm_provider == "anthropic" and self.anthropic_api_key is None:
            problems.append("ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic")
        if problems:
            raise ValueError("; ".join(problems))
        return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Settings for the running process, loaded once."""
    return Settings()
