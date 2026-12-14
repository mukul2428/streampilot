# syntax=docker/dockerfile:1.7
# One image recipe for every Node service:
#   docker build -f docker/node.Dockerfile --build-arg PACKAGE=@streampilot/bff .
#
# 1. prune:   keep only the package and the workspace packages it depends on (turbo prune)
# 2. build:   install with the lockfile, compile, then copy the package with its production
#             dependencies only into /out (pnpm deploy)
# 3. runtime: node slim, non-root, nothing but /out
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH HUSKY=0 CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS prune
ARG PACKAGE
COPY . .
RUN pnpm dlx turbo@2.11.14 prune "${PACKAGE}" --docker

FROM base AS build
ARG PACKAGE
COPY --from=prune /repo/out/json/ .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
RUN pnpm turbo run build --filter="${PACKAGE}"
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter="${PACKAGE}" deploy --prod --legacy /out

FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
# Configuration comes from the task's environment and secrets, never from a .env file.
CMD ["node", "dist/main.js"]
