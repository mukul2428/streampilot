import { type ServerEvent } from './sse';

/**
 * The copilot chat as state + a reducer over the server's events. Pure, so the whole
 * conversation logic is unit tested without a browser.
 */

export interface Citation {
  kind: 'title' | 'guideline';
  id: string;
  label: string;
}

export interface ToolActivity {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  status: 'running' | 'ok' | 'failed';
}

export interface PendingAction {
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  agent?: string;
  tools: ToolActivity[];
  citations: Citation[];
  pending: PendingAction[];
  blocked: boolean;
  streaming: boolean;
  error?: string;
}

export interface ChatState {
  threadId: string | null;
  turns: ChatTurn[];
  busy: boolean;
}

export type ChatAction =
  | { type: 'ask'; id: string; text: string }
  | { type: 'confirm'; approved: boolean }
  | { type: 'event'; event: ServerEvent }
  | { type: 'failed'; message: string }
  | { type: 'reset'; threadId: string | null; turns: ChatTurn[]; pending?: PendingAction[] };

export const initialChat: ChatState = { threadId: null, turns: [], busy: false };

function turn(id: string, role: ChatTurn['role'], text = ''): ChatTurn {
  return {
    id,
    role,
    text,
    tools: [],
    citations: [],
    pending: [],
    blocked: false,
    streaming: role === 'assistant',
  };
}

function parse(data: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A field of an event as text (events are JSON from the server, so check the type). */
function text(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return fallback;
}

/** Apply `update` to the last assistant turn (the one being streamed). */
function updateLast(state: ChatState, update: (turn: ChatTurn) => ChatTurn): ChatState {
  const index = state.turns.findLastIndex((t) => t.role === 'assistant');
  const current = state.turns[index];
  if (current === undefined) return state;
  const turns = [...state.turns];
  turns[index] = update(current);
  return { ...state, turns };
}

function applyEvent(state: ChatState, { event, data }: ServerEvent): ChatState {
  const body = parse(data);
  switch (event) {
    case 'thread':
      return typeof body.threadId === 'string' ? { ...state, threadId: body.threadId } : state;
    case 'route':
      return updateLast(state, (t) => ({ ...t, agent: text(body.agent) }));
    case 'tool_call':
      // Text streamed before a tool call is the model thinking aloud: drop it.
      return updateLast(state, (t) => ({
        ...t,
        text: '',
        tools: [
          ...t.tools,
          {
            id: text(body.id, String(t.tools.length)),
            tool: text(body.tool, 'tool'),
            args: (body.args as Record<string, unknown> | undefined) ?? {},
            status: 'running',
          },
        ],
      }));
    case 'tool_result':
      return updateLast(state, (t) => ({
        ...t,
        tools: t.tools.map((tool) =>
          tool.id === body.id ? { ...tool, status: body.ok === true ? 'ok' : 'failed' } : tool,
        ),
      }));
    case 'token':
      return updateLast(state, (t) => ({ ...t, text: t.text + text(body.text) }));
    case 'blocked':
      return updateLast(state, (t) => ({ ...t, blocked: true }));
    case 'answer':
      // The checked final text replaces the streamed preview.
      return updateLast(state, (t) => ({ ...t, text: text(body.text) }));
    case 'citations':
      return updateLast(state, (t) => ({
        ...t,
        citations: Array.isArray(body.items) ? (body.items as Citation[]) : [],
      }));
    case 'confirmation_required':
      return updateLast(state, (t) => ({
        ...t,
        pending: Array.isArray(body.actions) ? (body.actions as PendingAction[]) : [],
      }));
    case 'error':
      return updateLast(state, (t) => ({
        ...t,
        streaming: false,
        error: text(body.message, 'Something went wrong'),
      }));
    case 'done':
      return { ...updateLast(state, (t) => ({ ...t, streaming: false })), busy: false };
    default:
      return state;
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'ask':
      return {
        ...state,
        busy: true,
        turns: [
          ...state.turns,
          turn(`${action.id}-q`, 'user', action.text),
          turn(`${action.id}-a`, 'assistant'),
        ],
      };
    case 'confirm':
      return {
        ...updateLast(state, (t) => ({ ...t, pending: [], streaming: true })),
        busy: true,
      };
    case 'event':
      return applyEvent(state, action.event);
    case 'failed':
      return {
        ...updateLast(state, (t) => ({ ...t, streaming: false, error: action.message })),
        busy: false,
      };
    case 'reset': {
      const turns = [...action.turns];
      if (action.pending && action.pending.length > 0) {
        // A change from an earlier visit still waits for a decision.
        turns.push({ ...turn('pending', 'assistant'), streaming: false, pending: action.pending });
      }
      return { threadId: action.threadId, turns, busy: false };
    }
  }
}

/** Short human text for a tool call chip, e.g. "get_top_errors(days: 3)". */
export function describeTool(tool: string, args: Record<string, unknown>): string {
  const parts = Object.entries(args).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  const text = `${tool}(${parts.join(', ')})`;
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
