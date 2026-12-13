#!/usr/bin/env bash
# Start the local backing services and wait until every one is healthy.
set -euo pipefail
cd "$(dirname "$0")/.."

compose=(docker compose -f docker/docker-compose.yml)

"${compose[@]}" up -d --wait --wait-timeout 300 postgres redis localstack keycloak kafka camunda \
  observability
# One-shot job: create the Kafka topics, then exit.
"${compose[@]}" run --rm kafka-init > /dev/null

cat <<'MSG'

StreamPilot infrastructure is up:
  Postgres    localhost:5432  (databases: catalog, ai)
  Redis       localhost:6379
  LocalStack  http://localhost:4566
  Keycloak    http://localhost:8080  (admin / admin)
  Kafka       localhost:9092  (topics: playback.events, playback.events.dlq)
  Camunda     http://localhost:8088  (demo / demo: Operate, Tasklist; REST API /v2)
  Grafana     http://localhost:3002  (traces, metrics, logs; OTLP on 4317 / 4318)
MSG
