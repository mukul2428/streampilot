import { serverEnv } from './env';
import { getSessionInfo } from './session';

const MAX_BODY_BYTES = 16 * 1024;

const errorResponse = (status: number, code: string, message: string) =>
  Response.json({ statusCode: status, code, message }, { status });

/**
 * Forwards a copilot request to the BFF with the user's access token, and streams the
 * Server-Sent Events back to the browser unchanged. Holds no business logic.
 */
export async function proxyCopilotStream(request: Request, bffPath: string): Promise<Response> {
  const env = serverEnv();
  // CSRF defence in depth (the session cookie is also SameSite=Lax).
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    return errorResponse(415, 'BAD_REQUEST', 'Expected application/json');
  }
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(env.AUTH_URL).origin) {
    return errorResponse(403, 'FORBIDDEN', 'Cross-origin request refused');
  }
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return errorResponse(413, 'BAD_REQUEST', 'Request too large');

  const session = await getSessionInfo();
  if (!session) return errorResponse(401, 'UNAUTHENTICATED', 'Please sign in again');

  try {
    const upstream = await fetch(`${env.BFF_URL}${bffPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
      },
      body,
      // Stops the agent run when the user leaves or presses stop.
      signal: request.signal,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-cache, no-transform',
      },
    });
  } catch {
    return errorResponse(502, 'DEPENDENCY_UNAVAILABLE', 'The service is unavailable');
  }
}
