/**
 * The framework-free part of the package: principals, OIDC access tokens and
 * internal service tokens. Import `@streampilot/auth/core` from code that does not
 * run on NestJS (the MCP server), so it does not need the Nest peer dependencies.
 */
export * from './principal';
export * from './oidc';
export * from './internal-token';
