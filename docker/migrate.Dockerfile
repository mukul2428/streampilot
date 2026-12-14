# syntax=docker/dockerfile:1
# One-off database migration image for AWS (see docker/migrate/migrate.sh).
# Build from the repo root: docker build -f docker/migrate.Dockerfile -t streampilot/migrate .
FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /migrate
# Only the Prisma CLI, pinned to the catalog's version; its install fetches the schema engine.
RUN npm install --no-save --no-package-lock --no-audit --no-fund prisma@7.10.1

COPY services/catalog/prisma.config.ts ./
COPY services/catalog/prisma/schema.prisma ./prisma/schema.prisma
COPY services/catalog/prisma/migrations ./prisma/migrations
COPY docker/postgres/init/01-databases.sh docker/migrate/migrate.sh ./

USER node
CMD ["./migrate.sh"]
