# ADR 0003: NestJS services compiled to CommonJS, tested with Jest

- Status: accepted
- Date: 2026-12-12

## Context

The spec asks for NestJS services tested with Jest and Supertest. The current releases of
several dependencies ship as ES modules only: NestJS 12, `jose` 6 (JWT checks) and the Prisma 7
client. Phase 0 set the Node packages up as TypeScript compiled to CommonJS.

Node.js 24 can `require()` an ES module (stable since 22.12 / 23.0, unflagged), so CommonJS code
can load these packages directly. Jest 30 runs tests in VM contexts, where that only works with
the `--experimental-vm-modules` flag.

## Decision

- Keep the services in CommonJS (`module: NodeNext`, no `"type": "module"`), matching Phase 0.
- Run Jest with `NODE_OPTIONS='--experimental-vm-modules --disable-warning=ExperimentalWarning'`
  in every package whose tests load an ES-module-only dependency.
- Require Node.js 24.9 or later (`engines` in package.json, `.nvmrc` = 24).
- Prisma 7 uses the `prisma-client` generator with `moduleFormat = "cjs"`, output to
  `src/generated/prisma` (git-ignored, rebuilt by `pnpm generate`).

## Consequences

- One flag in the test scripts instead of moving every package to ESM, or swapping Jest for
  Vitest, which the spec does not use.
- The flag is still "experimental" in Jest's terms. If a future Jest drops it or Node changes,
  the move is to ESM output (`"type": "module"`) or Vitest. Both are mechanical changes.
- Considered and rejected: pinning older CommonJS releases (NestJS 10, jose 5). They are
  behind on security fixes, and the point of the project is a current stack.
