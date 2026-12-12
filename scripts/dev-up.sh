#!/usr/bin/env bash
# One command for local development: infrastructure, env files, database migrations,
# seed data, then the web app, BFF and services in watch mode (Ctrl+C stops them).
# Safe to re-run: env files are only created when missing, and the seeds are idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."

./scripts/infra-up.sh

# Local env files from the committed examples (all git-ignored).
for dir in services/catalog services/entitlement services/playback services/bff services/ai; do
  if [ ! -f "$dir/.env" ]; then
    cp "$dir/.env.example" "$dir/.env"
    echo "Created $dir/.env"
  fi
done
if [ ! -f apps/web/.env.local ]; then
  # Auth.js needs a random secret to encrypt the session cookie.
  sed "s|^AUTH_SECRET=$|AUTH_SECRET=$(openssl rand -base64 32)|" apps/web/.env.example \
    > apps/web/.env.local
  echo "Created apps/web/.env.local"
fi

# Shared packages and the seed data must be built before the seeds run.
pnpm turbo run build --filter='!@streampilot/web' --output-logs=errors-only

pnpm --filter @streampilot/catalog db:migrate
pnpm --filter @streampilot/catalog db:seed
pnpm --filter @streampilot/entitlement db:seed

# Python dependencies for the AI service (fast when already installed).
(cd services/ai && uv sync --locked --quiet)

cat <<'MSG'

Starting StreamPilot:
  Web app      http://localhost:3000   (sign in as viewer / viewer, free / free, editor / editor)
  BFF          http://localhost:4000/graphql
  Catalog      http://localhost:4001/docs
  Entitlement  http://localhost:4002/docs
  Playback     http://localhost:4003/docs
  AI           http://localhost:8000/docs  (embeds the catalog on first start)
MSG

exec pnpm turbo run dev \
  --filter=@streampilot/web \
  --filter=@streampilot/bff \
  --filter=@streampilot/catalog \
  --filter=@streampilot/entitlement \
  --filter=@streampilot/playback \
  --filter=@streampilot/ai
