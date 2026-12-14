# syntax=docker/dockerfile:1.7
# The Next.js apps: docker build -f docker/next.Dockerfile --build-arg APP=web .
#
# Not Next's standalone output: the apps load the OpenTelemetry SDK at runtime, outside the
# bundle (instrumentation.node.ts), and standalone tracing would leave it out. Instead the
# image holds the app's production dependencies (pnpm deploy) plus its .next build.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH HUSKY=0 CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

FROM base AS prune
ARG APP
COPY . .
RUN pnpm dlx turbo@2.11.14 prune "@streampilot/${APP}" --docker

FROM base AS build
ARG APP
COPY --from=prune /repo/out/json/ .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
RUN pnpm turbo run build --filter="@streampilot/${APP}"
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter="@streampilot/${APP}" deploy --prod --legacy /out \
    && rm -rf /out/.next && cp -r "apps/${APP}/.next" /out/.next \
    && rm -rf /out/.next/cache

FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start"]
