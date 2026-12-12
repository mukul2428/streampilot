import { serverEnv } from '@/lib/env';
import { getSessionInfo } from '@/lib/session';

const MAX_BODY_BYTES = 64 * 1024;

const graphqlError = (code: string, message: string, status = 200) =>
  Response.json({ errors: [{ message, extensions: { code } }] }, { status });

/**
 * The browser's only way to the BFF: forwards the GraphQL request with the user's
 * access token from the session cookie. Holds no business logic.
 */
export async function POST(request: Request): Promise<Response> {
  const env = serverEnv();
  // CSRF defence in depth (the session cookie is also SameSite=Lax): a cross-site form
  // cannot send application/json, and browsers always send Origin on POST.
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    return graphqlError('BAD_REQUEST', 'Expected application/json', 415);
  }
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== new URL(env.AUTH_URL).origin) {
    return graphqlError('FORBIDDEN', 'Cross-origin request refused', 403);
  }
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) {
    return graphqlError('BAD_REQUEST', 'Request too large', 413);
  }

  const session = await getSessionInfo();
  if (!session) return graphqlError('UNAUTHENTICATED', 'Please sign in again');

  try {
    const upstream = await fetch(env.BFF_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  } catch {
    return graphqlError('DEPENDENCY_UNAVAILABLE', 'The service is unavailable', 502);
  }
}
