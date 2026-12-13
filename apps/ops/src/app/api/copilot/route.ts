import { proxyCopilotStream } from '@/lib/stream-proxy';

/** Ask the copilot: { message, threadId? } → text/event-stream. */
export function POST(request: Request): Promise<Response> {
  return proxyCopilotStream(request, '/copilot/stream');
}
