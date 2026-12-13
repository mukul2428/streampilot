#!/usr/bin/env node
import type { Principal } from '@streampilot/auth/core';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { StreamPilotApi } from './api';
import { loadStdioEnv } from './env';
import { log } from './log';
import { createMcpServer } from './server';

/**
 * stdio entry point: an MCP client on the same machine starts this process and
 * talks to it over stdin/stdout. There is no user to sign in, so the process acts
 * as a fixed service identity with the role from MCP_STDIO_ROLE. Being able to run
 * it already requires the internal token secret, i.e. trusted local access.
 */
async function main(): Promise<void> {
  const env = loadStdioEnv();
  const principal: Principal = {
    userId: 'service:mcp-stdio',
    username: 'mcp-stdio',
    roles: [env.MCP_STDIO_ROLE],
  };
  const api = new StreamPilotApi({
    catalogUrl: env.CATALOG_URL,
    aiUrl: env.AI_URL,
    workflowUrl: env.WORKFLOW_URL,
    internalTokenSecret: env.INTERNAL_TOKEN_SECRET,
    timeoutMs: env.REQUEST_TIMEOUT_MS,
  });

  const server = createMcpServer(api, principal);
  await server.connect(new StdioServerTransport());
  log('mcp stdio server ready', { role: env.MCP_STDIO_ROLE });
}

main().catch((error: unknown) => {
  log('mcp stdio server failed to start', {
    error: error instanceof Error ? error.message : 'unknown',
  });
  process.exit(1);
});
