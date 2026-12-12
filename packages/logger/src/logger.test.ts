import { context, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { Writable } from 'node:stream';
import { createLogger } from './logger';

function memoryStream() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { lines, stream };
}

describe('createLogger', () => {
  const contextManager = new AsyncLocalStorageContextManager();

  beforeAll(() => {
    context.setGlobalContextManager(contextManager.enable());
  });

  afterAll(() => {
    context.disable();
  });

  it('writes JSON with service, string level, ISO time and message', () => {
    const { lines, stream } = memoryStream();
    const logger = createLogger({
      service: 'catalog',
      destination: stream,
      base: { version: '1.2.3' },
    });

    logger.info({ titleId: 't-1' }, 'title loaded');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      service: 'catalog',
      version: '1.2.3',
      level: 'info',
      message: 'title loaded',
      titleId: 't-1',
    });
    expect(typeof lines[0]!.time).toBe('string');
    expect(Number.isNaN(Date.parse(lines[0]!.time as string))).toBe(false);
  });

  it('respects the level', () => {
    const { lines, stream } = memoryStream();
    const logger = createLogger({ service: 'bff', level: 'warn', destination: stream });

    logger.info('dropped');
    logger.warn('kept');

    expect(lines.map((line) => line.message)).toEqual(['kept']);
  });

  it('redacts credentials', () => {
    const { lines, stream } = memoryStream();
    const logger = createLogger({ service: 'bff', destination: stream });

    logger.info(
      {
        req: { headers: { authorization: 'Bearer abc', cookie: 'sid=1', accept: 'json' } },
        user: { password: 'hunter2', name: 'ana' },
        apiKey: 'sk-123',
      },
      'request',
    );

    const line = lines[0]!;
    expect(line.req).toEqual({
      headers: { authorization: '[REDACTED]', cookie: '[REDACTED]', accept: 'json' },
    });
    expect(line.user).toEqual({ password: '[REDACTED]', name: 'ana' });
    expect(line.apiKey).toBe('[REDACTED]');
  });

  it('adds trace and span ids when a span is active', () => {
    const { lines, stream } = memoryStream();
    const logger = createLogger({ service: 'ai', destination: stream });
    const span = trace.wrapSpanContext({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: TraceFlags.SAMPLED,
    });

    context.with(trace.setSpan(context.active(), span), () => {
      logger.info('inside span');
    });
    logger.info('outside span');

    expect(lines[0]).toMatchObject({
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
      trace_flags: '01',
    });
    expect(lines[1]).not.toHaveProperty('trace_id');
  });
});
