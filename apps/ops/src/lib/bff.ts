import { serverEnv } from './env';
import { getSessionInfo } from './session';

export class BffError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A GraphQL request to the BFF as the signed-in user, from server components only.
 * Throws BffError with the GraphQL error code (FORBIDDEN, UNAUTHENTICATED, ...).
 */
export async function bffQuery<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const session = await getSessionInfo();
  if (!session) throw new BffError('UNAUTHENTICATED', 'Please sign in again');
  const response = await fetch(`${serverEnv().BFF_URL}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${session.accessToken}`,
    },
    body: JSON.stringify({ query, variables }),
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as {
    data?: T;
    errors?: { message: string; extensions?: { code?: string } }[];
  };
  const error = body.errors?.[0];
  if (error) throw new BffError(error.extensions?.code ?? 'ERROR', error.message);
  if (!body.data) throw new BffError('ERROR', 'Empty response');
  return body.data;
}
