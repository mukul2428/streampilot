# syntax=docker/dockerfile:1.7
# The Python AI service: docker build -f docker/ai.Dockerfile .
ARG PYTHON_VERSION=3.12

FROM python:${PYTHON_VERSION}-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.13.14 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never \
    FASTEMBED_CACHE_PATH=/app/models
WORKDIR /app
COPY services/ai/pyproject.toml services/ai/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev --no-install-project
# Bake the local embedding model (~70 MB) into the image: tasks start without downloading it.
RUN .venv/bin/python -c "from fastembed import TextEmbedding; TextEmbedding('BAAI/bge-small-en-v1.5')"
COPY services/ai/app ./app

FROM python:${PYTHON_VERSION}-slim AS runtime
RUN useradd --create-home --uid 10001 app
WORKDIR /app
COPY --from=build --chown=app:app /app /app
COPY --chown=app:app docs/editorial-guidelines /app/guidelines
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 \
    GUIDELINES_DIR=/app/guidelines FASTEMBED_CACHE_PATH=/app/models
USER app
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
