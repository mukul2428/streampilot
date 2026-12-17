import './instrument';
import { createAccessTokenVerifier } from '@streampilot/auth/core';
import { StreamPilotApi } from './api';
import { loadHttpEnv } from './env';
import { createHttpServer, MCP_PATH } from './http';
import { log } from './log';

/** Streamable HTTP entry point: `pnpm start`. Callers sign in with Keycloak. */
function main(): void {
  const env = loadHttpEnv();
  const api = new StreamPilotApi({
    catalogUrl: env.CATALOG_URL,
    aiUrl: env.AI_URL,
    workflowUrl: env.WORKFLOW_URL,
    internalTokenSecret: env.INTERNAL_TOKEN_SECRET,
    timeoutMs: env.REQUEST_TIMEOUT_MS,
  });
  const server = createHttpServer({
    api,
    verifyAccessToken: createAccessTokenVerifier({
      issuer: env.OIDC_ISSUER_URL,
      audience: env.OIDC_AUDIENCE,
      ...(env.OIDC_DISCOVERY_URL ? { discoveryUrl: env.OIDC_DISCOVERY_URL } : {}),
    }),
    allowedHosts: env.MCP_ALLOWED_HOSTS,
    log,
  });

  server.listen(env.PORT, env.HOST, () => {
    log('mcp server listening', { url: `http://${env.HOST}:${env.PORT}${MCP_PATH}` });
  });

  const shutdown = (): void => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main();
