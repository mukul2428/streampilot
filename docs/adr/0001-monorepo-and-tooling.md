# ADR 0001: Monorepo with Turborepo + pnpm, TypeScript 6, uv for Python

- Status: accepted
- Date: 2026-12-12

## Context

StreamPilot has two Next.js apps, seven Node services, Lambdas, shared libraries and one Python
service. Services share contracts (event schemas, OpenAPI), configuration and libraries such as
logging and resilience, and a change often touches several of them at once.

## Decision

- **One repository.** pnpm workspaces link the shared packages (`@streampilot/*`) without publishing them.
  Turborepo runs `build`/`lint`/`typecheck`/`test` in dependency order and caches results.
- **TypeScript 6.0, not 7.0.** TypeScript 7 (the native Go port) is out, but typescript-eslint
  (`<6.1`) and ts-jest (`<7`) do not support it yet. Revisit when they do; `tsc` speed is the gain.
- **CommonJS output** (`module: NodeNext`, no `"type": "module"`). NestJS, Jest and Prisma all work
  best with CommonJS today; nothing in the project needs ESM-only packages.
- **Python with uv**, outside the pnpm workspace. CI runs Ruff, mypy (strict) and Pytest for it in its own job.
- **pnpm 12 supply-chain defaults kept:** dependency install scripts are blocked except those listed in
  `allowBuilds`, and new releases must reach a minimum age before install.

## Consequences

- One PR can change a contract and every consumer together; CI checks all of it at once.
- Every package builds to `dist/`; consumers depend on the built output (`dependsOn: ["^build"]`).
- Two toolchains (pnpm, uv) to install, documented in the README.
