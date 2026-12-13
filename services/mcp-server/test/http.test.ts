import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { AuthenticationError, type AccessTokenVerifier } from '@streampilot/auth/core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpServer } from '../src/http';
import { EDITOR, fakeServices, IDS, makeApi, resultJson, VIEWER } from './support';

/** Stands in for Keycloak: two known tokens, everything else is invalid. */
const verifyAccessToken: AccessTokenVerifier = (token) => {
  if (token === 'editor-token') return Promise.resolve(EDITOR);
  if (token === 'viewer-token') return Promise.resolve(VIEWER);
  return Promise.reject(new AuthenticationError('Invalid access token (ERR_JWS_INVALID)'));
};

describe('Streamable HTTP transport', () => {
  let server: Server;
  let baseUrl: string;
  const services = fakeServices();

  beforeAll(async () => {
    server = createHttpServer({
      api: makeApi(services.fetch),
      verifyAccessToken,
      allowedHosts: ['localhost', '127.0.0.1'],
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  async function clientWith(token: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    await client.connect(transport);
    return client;
  }

  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'raw', version: '1' },
    },
  };

  function post(headers: Record<string, string>, body: unknown = initialize): Promise<Response> {
    return fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  it('answers the liveness probe without auth', async () => {
    const response = await fetch(`${baseUrl}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('serves a signed-in editor end to end', async () => {
    const client = await clientWith('editor-token');

    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('get_top_playback_errors');

    const result = await client.callTool({ name: 'get_title', arguments: { titleId: IDS.heist } });
    expect(resultJson(result)).toMatchObject({ id: IDS.heist });
    expect(services.calls.at(-1)?.principal.userId).toBe(EDITOR.userId);
    await client.close();
  });

  it('builds the tool list from each caller’s own token', async () => {
    const client = await clientWith('viewer-token');
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).not.toContain('get_top_playback_errors');
    await client.close();
  });

  it('challenges a request with no token', async () => {
    const response = await post({});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer realm="streampilot"');
    expect(await response.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rejects an invalid token', async () => {
    const response = await post({ authorization: 'Bearer forged' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('refuses foreign origins (DNS rebinding)', async () => {
    const response = await post({
      authorization: 'Bearer editor-token',
      origin: 'https://evil.example',
    });
    expect(response.status).toBe(403);
  });

  it('allows only POST on the MCP endpoint', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      headers: { authorization: 'Bearer editor-token' },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('returns 404 elsewhere', async () => {
    const response = await fetch(`${baseUrl}/admin`);
    expect(response.status).toBe(404);
  });
});
