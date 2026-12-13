import { proxyCopilotStream } from '@/lib/stream-proxy';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Approve or decline a pending change: { approved } → the rest of the run as events. */
export async function POST(
  request: Request,
  context: RouteContext<'/api/copilot/[threadId]/confirm'>,
): Promise<Response> {
  const { threadId } = await context.params;
  if (!UUID.test(threadId)) {
    return Response.json(
      { statusCode: 400, code: 'BAD_REQUEST', message: 'Invalid thread id' },
      { status: 400 },
    );
  }
  return proxyCopilotStream(request, `/copilot/threads/${threadId}/confirm`);
}
