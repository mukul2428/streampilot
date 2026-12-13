'use client';

import { BookOpen, Check, Film, Loader2, Send, ShieldAlert, Square, Wrench, X } from 'lucide-react';
import { useReducer, useRef, useState, type SyntheticEvent } from 'react';
import { chatReducer, describeTool, type ChatTurn, type PendingAction } from '@/lib/chat';
import { readEvents } from '@/lib/sse';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';

const SUGGESTIONS = [
  'Which playback errors went up in the last 3 days, and which titles are affected?',
  'How much did AI cost this week, and how much did the semantic cache save?',
  'Find a feel-good family movie and check its maturity rating against our guidelines.',
  'What do our guidelines say about rating horror titles?',
];

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: string; code?: string };
    return body.message ?? body.code ?? `Request failed (${String(response.status)})`;
  } catch {
    return `Request failed (${String(response.status)})`;
  }
}

export function CopilotChat(props: {
  threadId: string | null;
  turns: ChatTurn[];
  pending: PendingAction[];
}) {
  const [state, dispatch] = useReducer(chatReducer, props, (initial) =>
    chatReducer(
      { threadId: null, turns: [], busy: false },
      { type: 'reset', threadId: initial.threadId, turns: initial.turns, pending: initial.pending },
    ),
  );
  const [input, setInput] = useState('');
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  async function run(url: string, body: object): Promise<void> {
    abort.current = new AbortController();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: abort.current.signal,
      });
      if (!response.ok || !response.body) {
        dispatch({ type: 'failed', message: await errorMessage(response) });
        return;
      }
      for await (const event of readEvents(response.body)) {
        dispatch({ type: 'event', event });
        if (event.event === 'thread') {
          const { threadId } = JSON.parse(event.data) as { threadId: string };
          window.history.replaceState(null, '', `/copilot?thread=${threadId}`);
        }
        bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }
    } catch (error) {
      const stopped = error instanceof DOMException && error.name === 'AbortError';
      dispatch({ type: 'failed', message: stopped ? 'Stopped.' : 'Connection lost.' });
    } finally {
      abort.current = null;
    }
  }

  async function ask(text: string): Promise<void> {
    const message = text.trim();
    if (!message || state.busy) return;
    setInput('');
    dispatch({ type: 'ask', id: crypto.randomUUID(), text: message });
    await run('/api/copilot', { message, ...(state.threadId ? { threadId: state.threadId } : {}) });
  }

  async function confirm(approved: boolean): Promise<void> {
    if (!state.threadId) return;
    dispatch({ type: 'confirm', approved });
    await run(`/api/copilot/${state.threadId}/confirm`, { approved });
  }

  function onSubmit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    void ask(input);
  }

  return (
    <section className="flex min-h-[70vh] flex-col rounded-xl bg-zinc-900/50 ring-1 ring-zinc-800">
      <div className="flex-1 space-y-6 overflow-y-auto p-4">
        {state.turns.length === 0 && (
          <div className="mx-auto max-w-xl space-y-4 py-10 text-center">
            <h1 className="text-xl font-semibold">Ask the ops copilot</h1>
            <p className="text-sm text-zinc-400">
              It answers from the catalog, playback analytics, AI usage and the editorial
              guidelines, shows every tool it uses, and asks before changing anything.
            </p>
            <div className="grid gap-2 text-left text-sm">
              {SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => void ask(suggestion)}
                  className="rounded-md bg-zinc-900 px-3 py-2 text-zinc-300 ring-1 ring-zinc-800 hover:bg-zinc-800"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        )}
        {state.turns.map((turn) =>
          turn.role === 'user' ? (
            <div
              key={turn.id}
              className="ml-auto max-w-[80%] rounded-lg bg-zinc-800 px-4 py-2 whitespace-pre-wrap"
            >
              {turn.text}
            </div>
          ) : (
            <AssistantTurn key={turn.id} turn={turn} busy={state.busy} onConfirm={confirm} />
          ),
        )}
        <div ref={bottom} />
      </div>
      <form onSubmit={onSubmit} className="flex gap-2 border-t border-zinc-800 p-3">
        <label className="flex-1">
          <span className="sr-only">Your question</span>
          <input
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
            }}
            maxLength={4000}
            placeholder="Ask about titles, playback errors, AI cost or the guidelines"
            className="h-10 w-full rounded-md bg-zinc-950 px-3 text-sm ring-1 ring-zinc-800 outline-none placeholder:text-zinc-500 focus:ring-brand"
          />
        </label>
        {state.busy ? (
          <Button type="button" variant="secondary" onClick={() => abort.current?.abort()}>
            <Square className="size-4" aria-hidden /> Stop
          </Button>
        ) : (
          <Button type="submit" disabled={!input.trim()}>
            <Send className="size-4" aria-hidden /> Send
          </Button>
        )}
      </form>
    </section>
  );
}

function AssistantTurn(props: {
  turn: ChatTurn;
  busy: boolean;
  onConfirm: (approved: boolean) => Promise<void>;
}) {
  const { turn } = props;
  return (
    <div className="max-w-[90%] space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
        {turn.agent && (
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
            {turn.agent} agent
          </span>
        )}
        {turn.tools.map((tool) => (
          <span
            key={tool.id}
            className={cn(
              'flex items-center gap-1 rounded px-1.5 py-0.5 font-mono',
              tool.status === 'failed' ? 'bg-red-950 text-red-300' : 'bg-zinc-900 text-zinc-400',
            )}
            title={JSON.stringify(tool.args)}
          >
            {tool.status === 'running' ? (
              <Loader2 className="size-3 animate-spin" aria-label="running" />
            ) : (
              <Wrench className="size-3" aria-hidden />
            )}
            {describeTool(tool.tool, tool.args)}
          </span>
        ))}
      </div>

      {turn.blocked && (
        <p className="flex items-center gap-2 text-sm text-amber-300">
          <ShieldAlert className="size-4" aria-hidden /> Blocked by a guardrail
        </p>
      )}
      {(turn.text || turn.streaming) && (
        <div className="rounded-lg bg-zinc-900 px-4 py-3 whitespace-pre-wrap ring-1 ring-zinc-800">
          {turn.text}
          {turn.streaming && (
            <span className="ml-1 inline-block h-4 w-2 animate-pulse bg-zinc-500 align-middle" />
          )}
        </div>
      )}

      {turn.pending.length > 0 && (
        <div className="space-y-3 rounded-lg bg-amber-950/40 p-4 ring-1 ring-amber-900">
          <p className="text-sm font-medium text-amber-200">The copilot wants to make a change:</p>
          <ul className="space-y-1 font-mono text-xs text-amber-100">
            {turn.pending.map((action) => (
              <li key={action.toolCallId}>{describeTool(action.tool, action.args)}</li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button size="sm" disabled={props.busy} onClick={() => void props.onConfirm(true)}>
              <Check className="size-4" aria-hidden /> Approve
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={props.busy}
              onClick={() => void props.onConfirm(false)}
            >
              <X className="size-4" aria-hidden /> Decline
            </Button>
          </div>
        </div>
      )}

      {turn.citations.length > 0 && (
        <div className="flex flex-wrap gap-1.5 text-xs">
          <span className="text-zinc-500">Sources:</span>
          {turn.citations.map((citation) => (
            <span
              key={`${citation.kind}-${citation.id}`}
              className="flex items-center gap-1 rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-300 ring-1 ring-zinc-800"
              title={citation.id}
            >
              {citation.kind === 'title' ? (
                <Film className="size-3" aria-hidden />
              ) : (
                <BookOpen className="size-3" aria-hidden />
              )}
              {citation.label}
            </span>
          ))}
        </div>
      )}
      {turn.error && <p className="text-sm text-red-400">{turn.error}</p>}
    </div>
  );
}
