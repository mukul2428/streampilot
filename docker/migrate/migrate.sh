#!/bin/bash
# One-off migration task on AWS, run by the deploy workflow before the services roll out.
#  1. As the RDS master user: per-service roles, databases and schemas (the same script
#     the local Postgres runs on first start; safe to rerun).
#  2. As catalog_svc: the catalog's Prisma migrations.
# The AI service applies its own SQL migrations when it starts.
#
# Env: PGHOST, PGPORT, POSTGRES_USER, POSTGRES_PASSWORD (RDS master secret), and
# CATALOG_DB_PASSWORD, AI_DB_PASSWORD (service secrets, letters and digits only).
# PGSSLMODE defaults to require (RDS); the local Kubernetes cluster sets it to disable.
set -euo pipefail

export PGPASSWORD="$POSTGRES_PASSWORD" PGSSLMODE="${PGSSLMODE:-require}"
./01-databases.sh

export DATABASE_URL="postgresql://catalog_svc:${CATALOG_DB_PASSWORD}@${PGHOST}:${PGPORT:-5432}/catalog?schema=catalog&sslmode=${PGSSLMODE}"
./node_modules/.bin/prisma migrate deploy
