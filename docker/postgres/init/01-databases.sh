#!/bin/bash
# Runs once, on the first start of an empty data volume (`pnpm infra:reset` to rerun).
# Database per service: each service has its own role and database and cannot read the others'.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
  -- CREATEDB lets Prisma create its shadow database for migrations.
  CREATE ROLE catalog_svc LOGIN CREATEDB PASSWORD '${CATALOG_DB_PASSWORD}';
  CREATE DATABASE catalog OWNER catalog_svc;

  CREATE ROLE ai_svc LOGIN PASSWORD '${AI_DB_PASSWORD}';
  CREATE DATABASE ai OWNER ai_svc;

  -- Postgres lets every role connect to every database by default; only owners may here.
  REVOKE CONNECT ON DATABASE catalog FROM PUBLIC;
  REVOKE CONNECT ON DATABASE ai FROM PUBLIC;
SQL

# Title embeddings (schema "vectors") and LLM bookkeeping (schema "ai") belong to the AI service.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname ai <<-SQL
  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE SCHEMA IF NOT EXISTS ai AUTHORIZATION ai_svc;
  CREATE SCHEMA IF NOT EXISTS vectors AUTHORIZATION ai_svc;
SQL

# pg_trgm (fuzzy title search) is created by the catalog service's own migration, inside its schema.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname catalog <<-SQL
  CREATE SCHEMA IF NOT EXISTS catalog AUTHORIZATION catalog_svc;
SQL
