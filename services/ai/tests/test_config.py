import pytest
from pydantic import ValidationError

from app.config import Settings, get_settings

BASE_ENV = {
    "DATABASE_URL": "postgresql://ai_svc:ai_svc@localhost:5432/ai",
    "REDIS_URL": "redis://localhost:6379/0",
    "INTERNAL_TOKEN_SECRET": "test-secret-that-is-at-least-32-characters",
    "CATALOG_URL": "http://localhost:4001",
}


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    monkeypatch.chdir("/")  # keep a developer's local .env out of the tests
    for key, value in BASE_ENV.items():
        monkeypatch.setenv(key, value)
    return monkeypatch


def test_defaults_to_the_offline_fake_provider(env: pytest.MonkeyPatch) -> None:
    settings = Settings()
    assert settings.llm_provider == "fake"
    assert settings.embedding_dimensions == 1024
    assert settings.port == 8000


def test_requires_connections_and_the_internal_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir("/")
    for key in BASE_ENV:
        monkeypatch.delenv(key, raising=False)
    with pytest.raises(ValidationError) as error:
        Settings()
    fields = {e["loc"][0] for e in error.value.errors()}
    assert fields == {"database_url", "redis_url", "internal_token_secret", "catalog_url"}


def test_langfuse_is_off_unless_fully_configured(env: pytest.MonkeyPatch) -> None:
    env.setenv("LANGFUSE_PUBLIC_KEY", "pk")
    assert Settings().langfuse_enabled is False
    env.setenv("LANGFUSE_SECRET_KEY", "sk")
    env.setenv("LANGFUSE_HOST", "https://langfuse.example.com")
    assert Settings().langfuse_enabled is True


def test_real_provider_needs_model_ids(env: pytest.MonkeyPatch) -> None:
    env.setenv("LLM_PROVIDER", "bedrock")
    with pytest.raises(ValidationError, match="LLM_MODEL_LARGE and LLM_MODEL_SMALL"):
        Settings()

    env.setenv("LLM_MODEL_LARGE", "large-model-id")
    env.setenv("LLM_MODEL_SMALL", "small-model-id")
    assert Settings().llm_model_small == "small-model-id"


def test_openai_needs_an_api_key_which_is_never_printed(env: pytest.MonkeyPatch) -> None:
    env.setenv("EMBEDDING_PROVIDER", "openai")
    env.setenv("EMBEDDING_MODEL", "text-embedding-3-small")
    with pytest.raises(ValidationError, match="OPENAI_API_KEY"):
        Settings()

    env.setenv("OPENAI_API_KEY", "sk-test-secret")
    settings = Settings()
    assert settings.openai_api_key is not None
    assert settings.openai_api_key.get_secret_value() == "sk-test-secret"
    assert "sk-test-secret" not in repr(settings)


def test_anthropic_needs_an_api_key(env: pytest.MonkeyPatch) -> None:
    env.setenv("LLM_PROVIDER", "anthropic")
    env.setenv("LLM_MODEL_LARGE", "large")
    env.setenv("LLM_MODEL_SMALL", "small")
    with pytest.raises(ValidationError, match="ANTHROPIC_API_KEY"):
        Settings()


@pytest.mark.parametrize(("key", "value"), [("LLM_PROVIDER", "gpt"), ("PORT", "70000")])
def test_rejects_invalid_values(env: pytest.MonkeyPatch, key: str, value: str) -> None:
    env.setenv(key, value)
    with pytest.raises(ValidationError):
        Settings()


def test_get_settings_is_cached(env: pytest.MonkeyPatch) -> None:
    get_settings.cache_clear()
    assert get_settings() is get_settings()
    get_settings.cache_clear()


def test_empty_values_count_as_unset(env: pytest.MonkeyPatch) -> None:
    env.setenv("EMBEDDING_PROVIDER", "openai")
    env.setenv("EMBEDDING_MODEL", "text-embedding-3-small")
    env.setenv("OPENAI_API_KEY", "")
    with pytest.raises(ValidationError, match="OPENAI_API_KEY"):
        Settings()
