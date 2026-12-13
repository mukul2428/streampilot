import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  hostHeaderValidation,
  NodeStreamableHTTPServerTransport,
  originValidation,
} from '@modelcontextprotocol/node';
import { AuthenticationError, bearerToken, type AccessTokenVerifier } from '@streampilot/auth/core';
import type { StreamPilotApi } from './api';
import { createMcpServer } from './server';

export const MCP_PATH = '/mcp';

export interface HttpServerOptions {
  api: StreamPilotApi;
  /** Verifies the caller's Keycloak access token and returns who they are. */
  verifyAccessToken: AccessTokenVerifier;
  /** Hostnames accepted in the Host and Origin headers. */
  allowedHosts: string[];
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** RFC 6750 challenge: tells the client to fetch a token and retry. */
function unauthorized(res: ServerResponse, error?: 'invalid_token'): void {
  const challenge =
    error === undefined
      ? 'Bearer realm="streampilot"'
      : `Bearer realm="streampilot", error="${error}"`;
  sendJson(
    res,
    401,
    { code: 'UNAUTHENTICATED', message: 'A valid bearer access token is required' },
    { 'www-authenticate': challenge },
  );
}

/**
 * The Streamable HTTP endpoint. It is stateless: each POST gets its own server and
 * transport, built for the caller its access token names. No sessions to store or
 * expire, so any replica can answer any request. The cost is that the server cannot
 * push messages to the client, and these read-only tools never need to.
 */
export function createHttpServer(options: HttpServerOptions): Server {
  const validateHost = hostHeaderValidation(options.allowedHosts);
  const validateOrigin = originValidation(options.allowedHosts);
  const log = options.log ?? (() => undefined);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (path === '/health/live' && req.method === 'GET') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (path !== MCP_PATH) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
      return;
    }
    // DNS-rebinding protection: a page on another site must not reach a local server.
    // The guards answer with 403 themselves.
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;

    if (req.method !== 'POST') {
      // Stateless: no server-to-client stream (GET) and no session to end (DELETE).
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' }, { allow: 'POST' });
      return;
    }

    const token = bearerToken(req.headers.authorization);
    if (token === undefined) {
      unauthorized(res);
      return;
    }
    let principal;
    try {
      principal = await options.verifyAccessToken(token);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        unauthorized(res, 'invalid_token');
        return;
      }
      throw error;
    }

    const server = createMcpServer(options.api, principal);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // One JSON response per request instead of an SSE stream: nothing here streams.
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
    log('mcp request', { user: principal.username });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      log('mcp request failed', { error: error instanceof Error ? error.message : 'unknown' });
      if (!res.headersSent) {
        sendJson(res, 500, { code: 'INTERNAL', message: 'Internal error' });
      } else {
        res.end();
      }
    });
  });
}
