#!/bin/bash
# Database per service: each service has its own role and database and cannot read the others'.
#
# Locally it runs once, on the first start of an empty data volume (`pnpm infra:reset` to
# rerun). On AWS the one-off migrate task (docker/migrate) runs it before every rollout,
# as the RDS master user, so it is safe to run again: it creates only what is missing and
# resets the service passwords to the current secrets.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
  SELECT 'CREATE ROLE catalog_svc LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'catalog_svc')\gexec
  SELECT 'CREATE ROLE ai_svc LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ai_svc')\gexec
  -- CREATEDB lets Prisma create its shadow database for migrations.
  ALTER ROLE catalog_svc LOGIN CREATEDB PASSWORD '${CATALOG_DB_PASSWORD}';
  ALTER ROLE ai_svc LOGIN PASSWORD '${AI_DB_PASSWORD}';

  -- The RDS master user is not a superuser: it may create objects owned by a role only as
  -- a member of it. Locally (a superuser) this changes nothing.
  GRANT catalog_svc TO CURRENT_USER;
  GRANT ai_svc TO CURRENT_USER;

  SELECT 'CREATE DATABASE catalog OWNER catalog_svc' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'catalog')\gexec
  SELECT 'CREATE DATABASE ai OWNER ai_svc' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ai')\gexec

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
