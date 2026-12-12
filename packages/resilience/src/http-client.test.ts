import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CircuitOpenError, HttpError, NetworkError, TimeoutError } from './errors';
import {
  createHttpClient,
  parseRetryAfter,
  type HttpClient,
  type HttpClientEvent,
} from './http-client';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

/** A real HTTP server on a random port, so the tests exercise fetch, sockets and aborts. */
async function startServer(handler: Handler): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

function json(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

describe('HttpClient', () => {
  let server: Server | undefined;
  let client: HttpClient | undefined;
  const fastRetry = { retries: 2, baseDelayMs: 1, maxDelayMs: 5 };

  afterEach(async () => {
    client?.shutdown();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server!.close(resolve));
    }
    server = undefined;
    client = undefined;
  });

  it('sends JSON, query params and static plus dynamic headers', async () => {
    let seen: { url?: string; headers?: IncomingMessage['headers']; body?: string } = {};
    ({ server } = await startServer((req, res, body) => {
      seen = { url: req.url, headers: req.headers, body };
      json(res, 201, { id: 'abc' });
    }));
    const address = server.address() as AddressInfo;
    client = createHttpClient({
      name: 'catalog',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      headers: async () => ({ 'x-internal-token': 'signed' }),
    });

    const result = await client.post<{ id: string }>(
      '/titles',
      { name: 'Arrival' },
      {
        query: { dryRun: true, skip: undefined },
        headers: { 'x-request-id': 'r1' },
      },
    );

    expect(result).toEqual({ id: 'abc' });
    expect(seen.url).toBe('/v1/titles?dryRun=true');
    expect(seen.headers).toMatchObject({
      'content-type': 'application/json',
      accept: 'application/json',
      'x-internal-token': 'signed',
      'x-request-id': 'r1',
    });
    expect(JSON.parse(seen.body!)).toEqual({ name: 'Arrival' });
  });

  it('returns text bodies as strings and 204 as undefined', async () => {
    let url: string;
    ({ server, url } = await startServer((req, res) => {
      if (req.url === '/text') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('pong');
      } else if (req.url === '/bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{oops');
      } else {
        res.writeHead(204).end();
      }
    }));
    client = createHttpClient({ name: 'svc', baseUrl: url });

    await expect(client.get('/text')).resolves.toBe('pong');
    await expect(client.get('/bad-json')).resolves.toBe('{oops');
    await expect(client.delete('/thing')).resolves.toBeUndefined();
  });

  it('retries a GET on 503 and succeeds', async () => {
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      if (calls < 3) {
        json(res, 503, { error: 'busy' });
      } else {
        json(res, 200, { ok: true });
      }
    }));
    const events: HttpClientEvent[] = [];
    client = createHttpClient({
      name: 'svc',
      baseUrl: url,
      retry: fastRetry,
      onEvent: (e) => events.push(e),
    });

    await expect(client.get('/x')).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(2);
  });

  it('does not retry a POST unless it is marked idempotent', async () => {
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      json(res, 503, { error: 'busy' });
    }));
    client = createHttpClient({ name: 'svc', baseUrl: url, retry: fastRetry });

    await expect(client.post('/jobs', { a: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(1);

    await expect(client.post('/jobs', { a: 1 }, { idempotent: true })).rejects.toMatchObject({
      status: 503,
    });
    expect(calls).toBe(4);
  });

  it('does not retry a 404 and exposes the response body', async () => {
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      json(res, 404, { message: 'no such title' });
    }));
    client = createHttpClient({ name: 'svc', baseUrl: url, retry: fastRetry });

    const error = await client.get('/titles/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 404, body: { message: 'no such title' } });
    expect(calls).toBe(1);
  });

  it('honours Retry-After on 429', async () => {
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        json(res, 429, {}, { 'retry-after': '0' });
      } else {
        json(res, 200, 'ok');
      }
    }));
    const events: HttpClientEvent[] = [];
    client = createHttpClient({
      name: 'svc',
      baseUrl: url,
      retry: fastRetry,
      onEvent: (e) => events.push(e),
    });

    await expect(client.get('/x')).resolves.toBe('ok');
    expect(events[0]).toMatchObject({ type: 'retry', delayMs: 0 });
  });

  it('times out slow attempts and retries them', async () => {
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      setTimeout(() => {
        json(res, 200, {});
      }, 300).unref();
    }));
    client = createHttpClient({
      name: 'svc',
      baseUrl: url,
      timeoutMs: 30,
      retry: { ...fastRetry, retries: 1 },
    });

    await expect(client.get('/slow')).rejects.toBeInstanceOf(TimeoutError);
    expect(calls).toBe(2);
  });

  it('maps connection failures to NetworkError', async () => {
    const { server: closed, url } = await startServer(() => undefined);
    await new Promise((resolve) => closed.close(resolve));
    client = createHttpClient({ name: 'svc', baseUrl: url, retry: { retries: 0 } });

    const error = await client.get('/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).cause).toBeDefined();
  });

  it('passes a caller abort through without retrying', async () => {
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      setTimeout(() => {
        json(res, 200, {});
      }, 300).unref();
    }));
    client = createHttpClient({ name: 'svc', baseUrl: url, retry: fastRetry });
    const controller = new AbortController();

    const pending = client.get('/x', { signal: controller.signal });
    controller.abort(new Error('user navigated away'));

    await expect(pending).rejects.toThrow('user navigated away');
  });

  it('opens the breaker after repeated 5xx, fails fast, then recovers', async () => {
    let healthy = false;
    let calls = 0;
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      calls += 1;
      if (healthy) {
        json(res, 200, { ok: true });
      } else {
        json(res, 500, { error: 'boom' });
      }
    }));
    const states: string[] = [];
    client = createHttpClient({
      name: 'ai',
      baseUrl: url,
      retry: { retries: 0 },
      circuitBreaker: { volumeThreshold: 3, errorThresholdPercentage: 50, resetTimeoutMs: 50 },
      onEvent: (e) => {
        if (e.type === 'breaker') states.push(e.state);
      },
    });

    for (let i = 0; i < 3; i++) {
      await expect(client.get('/x')).rejects.toBeInstanceOf(HttpError);
    }
    expect(client.breakerState).toBe('open');

    const callsBefore = calls;
    await expect(client.get('/x')).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(callsBefore);

    healthy = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.breakerState).toBe('half-open');
    await expect(client.get('/x')).resolves.toEqual({ ok: true });
    expect(client.breakerState).toBe('closed');
    expect(states).toEqual(['open', 'half-open', 'closed']);
  });

  it('does not count 4xx responses toward opening the breaker', async () => {
    let url: string;
    ({ server, url } = await startServer((_req, res) => {
      json(res, 400, { error: 'bad input' });
    }));
    client = createHttpClient({
      name: 'svc',
      baseUrl: url,
      retry: { retries: 0 },
      circuitBreaker: { volumeThreshold: 2 },
    });

    for (let i = 0; i < 5; i++) {
      await expect(client.put('/x', 'raw')).rejects.toMatchObject({ status: 400 });
    }
    await expect(client.patch('/x', {})).rejects.toMatchObject({ status: 400 });
    expect(client.breakerState).toBe('closed');
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('2', now)).toBe(2_000);
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now)).toBe(5_000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});
