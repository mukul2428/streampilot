import type { Metadata } from 'next';
import Link from 'next/link';
import { CopilotChat } from '@/components/copilot-chat';
import { bffQuery } from '@/lib/bff';
import { type ChatTurn, type Citation, type PendingAction } from '@/lib/chat';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Copilot' };

interface ApiCitation {
  kind: 'TITLE' | 'GUIDELINE';
  id: string;
  label: string;
}
interface ApiAction {
  toolCallId?: string;
  tool: string;
  argsJson: string;
}
interface ThreadsData {
  copilotThreads: { id: string; title: string; updatedAt: string }[];
}
interface ThreadData {
  copilotThread: {
    messages: {
      id: string;
      role: string;
      content: string;
      toolCalls: ApiAction[];
      citations: ApiCitation[];
    }[];
    pendingActions: Required<ApiAction>[];
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const args = (json: string): Record<string, unknown> => JSON.parse(json) as Record<string, unknown>;
const citation = (c: ApiCitation): Citation => ({
  kind: c.kind === 'TITLE' ? 'title' : 'guideline',
  id: c.id,
  label: c.label,
});

/** The copilot: past conversations on the left, the selected one (or a new one) on the right. */
export default async function CopilotPage(props: PageProps<'/copilot'>) {
  const { thread } = await props.searchParams;
  const threadId = typeof thread === 'string' && UUID.test(thread) ? thread : null;

  const { copilotThreads: threads } = await bffQuery<ThreadsData>(
    '{ copilotThreads { id title updatedAt } }',
  );
  let turns: ChatTurn[] = [];
  let pending: PendingAction[] = [];
  if (threadId) {
    const { copilotThread } = await bffQuery<ThreadData>(
      `query Thread($id: ID!) { copilotThread(id: $id) {
        messages { id role content toolCalls { tool argsJson } citations { kind id label } }
        pendingActions { toolCallId tool argsJson }
      } }`,
      { id: threadId },
    );
    turns = copilotThread.messages.map((message) => ({
      id: message.id,
      role: message.role === 'user' ? 'user' : 'assistant',
      text: message.content,
      tools: message.toolCalls.map((call, index) => ({
        id: `${message.id}-${String(index)}`,
        tool: call.tool,
        args: args(call.argsJson),
        status: 'ok',
      })),
      citations: message.citations.map(citation),
      pending: [],
      blocked: false,
      streaming: false,
    }));
    pending = copilotThread.pendingActions.map((action) => ({
      toolCallId: action.toolCallId,
      tool: action.tool,
      args: args(action.argsJson),
    }));
  }

  return (
    <div className="grid flex-1 gap-6 md:grid-cols-[16rem_1fr]">
      <aside className="space-y-2">
        <Link
          href="/copilot"
          className="block rounded-md bg-zinc-800 px-3 py-2 text-sm font-medium hover:bg-zinc-700"
        >
          + New conversation
        </Link>
        <ul className="space-y-1 text-sm">
          {threads.map((item) => (
            <li key={item.id}>
              <Link
                href={`/copilot?thread=${item.id}`}
                className={cn(
                  'block truncate rounded-md px-3 py-2 hover:bg-zinc-900',
                  item.id === threadId ? 'bg-zinc-900 text-zinc-100' : 'text-zinc-400',
                )}
                title={item.title}
              >
                {item.title}
              </Link>
            </li>
          ))}
        </ul>
      </aside>
      <CopilotChat key={threadId ?? 'new'} threadId={threadId} turns={turns} pending={pending} />
    </div>
  );
}
