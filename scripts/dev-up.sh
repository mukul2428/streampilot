#!/usr/bin/env bash
# One command for local development: infrastructure, env files, database migrations,
# seed data, then the apps, BFF and services in watch mode (Ctrl+C stops them).
# Safe to re-run: env files are only created when missing, and the seeds are idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/infra-up.sh

# Local env files from the committed examples (all git-ignored).
for dir in services/catalog services/entitlement services/playback services/bff services/ai \
  services/mcp-server services/workflow; do
  if [ ! -f "$dir/.env" ]; then
    cp "$dir/.env.example" "$dir/.env"
    echo "Created $dir/.env"
  fi
done
for app in apps/web apps/ops; do
  if [ ! -f "$app/.env.local" ]; then
    # Auth.js needs a random secret to encrypt the session cookie.
    sed "s|^AUTH_SECRET=$|AUTH_SECRET=$(openssl rand -base64 32)|" "$app/.env.example" \
      > "$app/.env.local"
    echo "Created $app/.env.local"
  fi
done

# Shared packages and the seed data must be built before the seeds run.
pnpm turbo run build --filter='!@streampilot/web' --filter='!@streampilot/ops' \
  --output-logs=errors-only

# The build produced the on-upload Lambda bundle: (re)deploy it to LocalStack and connect
# the S3 trigger, so an upload from the ops console starts content approval.
docker compose -f docker/docker-compose.yml exec -T localstack \
  /opt/streampilot/scripts/deploy-lambdas.sh

pnpm --filter @streampilot/catalog db:migrate
pnpm --filter @streampilot/catalog db:seed
pnpm --filter @streampilot/entitlement db:seed

# Python dependencies for the AI service (fast when already installed).
(cd services/ai && uv sync --locked --quiet)

# The copilot and the enrichment/moderation workflows need an LLM. With the default
# LLM_PROVIDER=ollama, check the local Ollama server and pull the model once (~2.5 GB).
# Not fatal: without it, search still works and the agents answer "LLM unavailable".
env_value() { sed -n "s/^$1=//p" services/ai/.env | tail -1; }
if [ "$(env_value LLM_PROVIDER)" = "ollama" ]; then
  model="$(env_value LLM_MODEL_LARGE)"
  ollama_url="$(env_value OLLAMA_BASE_URL)"
  if ! command -v ollama > /dev/null; then
    echo "Ollama is not installed: brew install ollama (or set LLM_PROVIDER in services/ai/.env)."
  elif ! curl -sf "${ollama_url:-http://localhost:11434}/api/version" > /dev/null; then
    echo "Ollama is not running: start it with 'ollama serve' (or the Ollama app)."
  elif ! ollama list | awk 'NR > 1 { print $1 }' | grep -qx "$model"; then
    echo "Pulling the local LLM $model (one time)..."
    ollama pull "$model"
  fi
fi

cat <<'MSG'

Starting StreamPilot:
  Web app      http://localhost:3000   (sign in as viewer / viewer, free / free, editor / editor)
  Ops console  http://localhost:3001   (editor / editor or admin / admin: uploads, reviews,
                                       analytics, copilot, AI usage)
  BFF          http://localhost:4000/graphql
  Catalog      http://localhost:4001/docs
  Entitlement  http://localhost:4002/docs
  Playback     http://localhost:4003/docs
  AI           http://localhost:8000/docs  (embeds the catalog on first start)
  Workflow     http://localhost:4004/docs
  Camunda      http://localhost:8088   (demo / demo: Operate and Tasklist)
  Grafana      http://localhost:3002   (dashboards, traces, metrics and logs of every service)
  MCP (HTTP)   http://localhost:4005/mcp   (Keycloak bearer token; see services/mcp-server)
MSG

exec pnpm turbo run dev \
  --filter=@streampilot/web \
  --filter=@streampilot/ops \
  --filter=@streampilot/bff \
  --filter=@streampilot/catalog \
  --filter=@streampilot/entitlement \
  --filter=@streampilot/playback \
  --filter=@streampilot/workflow \
  --filter=@streampilot/ai \
  --filter=@streampilot/mcp-server
