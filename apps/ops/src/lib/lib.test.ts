import { chatReducer, describeTool, initialChat, type ChatState } from './chat';
import { formatChange, formatCount, formatPercent, formatUsd } from './format';
import { canUseOps, jwtClaims, rolesFrom } from './roles';
import { parseEvents, readEvents, type ServerEvent } from './sse';
import { safeCallbackUrl } from './utils';

describe('sse', () => {
  it('parses complete events and keeps the unfinished rest', () => {
    const { events, rest } = parseEvents(
      'event: token\ndata: {"text": "Hi"}\n\n: ping\n\nevent: done\r\ndata: {}\r\n\r\nevent: tok',
    );
    expect(events).toEqual([
      { event: 'token', data: '{"text": "Hi"}' },
      { event: 'done', data: '{}' },
    ]);
    expect(rest).toBe('event: tok');
  });

  it('joins multi-line data and defaults the event name', () => {
    expect(parseEvents('data: a\ndata: b\n\n').events).toEqual([
      { event: 'message', data: 'a\nb' },
    ]);
  });

  it('reads events split across chunks', async () => {
    const chunks = ['event: tok', 'en\ndata: {"text":"A"}\n', '\nevent: done\ndata: {}'];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const events: ServerEvent[] = [];
    for await (const event of readEvents(body)) events.push(event);
    expect(events.map((e) => e.event)).toEqual(['token', 'done']);
  });
});

describe('chat reducer', () => {
  const run = (state: ChatState, ...events: [string, object][]) =>
    events.reduce(
      (current, [event, data]) =>
        chatReducer(current, { type: 'event', event: { event, data: JSON.stringify(data) } }),
      state,
    );

  it('builds an answer from streamed events', () => {
    let state = chatReducer(initialChat, { type: 'ask', id: '1', text: 'Top errors?' });
    expect(state.busy).toBe(true);
    state = run(
      state,
      ['thread', { threadId: 't1' }],
      ['route', { agent: 'analytics', by: 'model' }],
      ['token', { text: 'Let me check' }],
      ['tool_call', { id: 'c1', tool: 'get_top_errors', args: { days: 3 } }],
      ['tool_result', { id: 'c1', tool: 'get_top_errors', ok: true }],
      ['token', { text: 'MANIFEST_' }],
      ['token', { text: 'TIMEOUT' }],
      ['answer', { text: 'MANIFEST_TIMEOUT leads.' }],
      ['citations', { items: [{ kind: 'title', id: 'x', label: 'Night Heist' }] }],
      ['done', {}],
    );
    const answer = state.turns[1];
    expect(state.threadId).toBe('t1');
    expect(state.busy).toBe(false);
    expect(answer).toMatchObject({
      role: 'assistant',
      agent: 'analytics',
      text: 'MANIFEST_TIMEOUT leads.',
      streaming: false,
      tools: [{ tool: 'get_top_errors', status: 'ok' }],
      citations: [{ label: 'Night Heist' }],
    });
  });

  it('handles confirmations, blocks, failed tools and errors', () => {
    let state = chatReducer(initialChat, { type: 'ask', id: '1', text: 'tag it' });
    state = run(
      state,
      ['tool_call', { id: 'c1', tool: 'semantic_search', args: {} }],
      ['tool_result', { id: 'c1', ok: false }],
      [
        'confirmation_required',
        { actions: [{ toolCallId: 'c2', tool: 'update_title_tags', args: {} }] },
      ],
      ['done', {}],
    );
    expect(state.turns[1]?.tools[0]?.status).toBe('failed');
    expect(state.turns[1]?.pending).toHaveLength(1);

    state = chatReducer(state, { type: 'confirm', approved: true });
    expect(state.turns[1]?.pending).toEqual([]);
    expect(state.busy).toBe(true);
    state = run(state, ['error', { code: 'COPILOT_FAILED', message: 'boom' }]);
    expect(state.turns[1]?.error).toBe('boom');

    state = chatReducer(state, { type: 'failed', message: 'Stopped.' });
    expect(state.busy).toBe(false);

    const blocked = run(chatReducer(initialChat, { type: 'ask', id: '2', text: 'x' }), [
      'blocked',
      { reasons: ['ignore_instructions'] },
    ]);
    expect(blocked.turns[1]?.blocked).toBe(true);
    // Unknown events and bad JSON are ignored.
    expect(chatReducer(blocked, { type: 'event', event: { event: 'other', data: '{' } })).toBe(
      blocked,
    );
  });

  it('restores a saved conversation with a pending change', () => {
    const state = chatReducer(initialChat, {
      type: 'reset',
      threadId: 't1',
      turns: [],
      pending: [{ toolCallId: 'c', tool: 'update_title_tags', args: { add: ['x'] } }],
    });
    expect(state.turns[0]?.pending).toHaveLength(1);
    expect(state.turns[0]?.streaming).toBe(false);
  });

  it('describes tool calls briefly', () => {
    expect(describeTool('get_top_errors', { days: 3 })).toBe('get_top_errors(days: 3)');
    expect(describeTool('x', { q: 'a'.repeat(100) })).toHaveLength(80);
  });
});

describe('roles', () => {
  const token = (claims: object) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

  it('reads Keycloak groups from the access token', () => {
    const roles = rolesFrom(jwtClaims(token({ groups: ['/viewer', '/Editor', '/other'] })));
    expect(roles).toEqual(['viewer', 'editor']);
    expect(canUseOps(roles)).toBe(true);
    expect(canUseOps(['viewer'])).toBe(false);
    expect(jwtClaims('not-a-jwt')).toEqual({});
    expect(jwtClaims('a.!!!.c')).toEqual({});
    expect(rolesFrom({})).toEqual([]);
  });
});

describe('format', () => {
  it('formats money, percentages, counts and changes', () => {
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(0.00042)).toBe('$0.00042');
    expect(formatUsd(1.5)).toBe('$1.50');
    expect(formatPercent(0.256)).toBe('25.6%');
    expect(formatCount(12345)).toBe('12,345');
    expect(formatChange(30, 10)).toBe('+200%');
    expect(formatChange(5, 10)).toBe('-50%');
    expect(formatChange(3, 0)).toBe('new');
    expect(formatChange(0, 0)).toBe('0%');
  });

  it('only allows same-site callback paths', () => {
    expect(safeCallbackUrl('/usage')).toBe('/usage');
    expect(safeCallbackUrl('//evil.test')).toBe('/');
    expect(safeCallbackUrl('/signin')).toBe('/');
    expect(safeCallbackUrl(7)).toBe('/');
  });
});
