import {
  CombinedGraphQLErrors,
  HttpLink,
  type OperationVariables,
  type TypedDocumentNode,
} from '@apollo/client';
import {
  ApolloClient,
  InMemoryCache,
  registerApolloClient,
} from '@apollo/client-integration-nextjs';
import { redirect } from 'next/navigation';
import { serverEnv } from '../env';
import type { DeviceType } from '../graphql';
import { getSessionInfo } from '../session';

/** Apollo Client for server components: one per request, calling the BFF with the user's token. */
const { query } = registerApolloClient(async () => {
  const session = await getSessionInfo();
  return new ApolloClient({
    cache: new InMemoryCache(),
    link: new HttpLink({
      uri: serverEnv().BFF_GRAPHQL_URL,
      headers: session ? { authorization: `Bearer ${session.accessToken}` } : {},
      // Pages show per-user data (entitlement, progress): never use Next's fetch cache.
      fetchOptions: { cache: 'no-store' },
    }),
  });
});

/**
 * Run a query for a page. A signed-out user is sent to sign in; other errors reach error.tsx.
 * `device` names the screen's device class to the BFF (`x-device-type`): fields without a
 * `device` or `length` argument then get that device's artwork sizes and synopsis.
 */
export async function fetchPage<TData, TVariables extends OperationVariables>(
  document: TypedDocumentNode<TData, TVariables>,
  variables: TVariables,
  { device = 'WEB' }: { device?: DeviceType } = {},
): Promise<TData> {
  try {
    const { data } = await query({
      query: document,
      variables,
      context: { headers: { 'x-device-type': device } },
    });
    if (data === undefined) throw new Error('The BFF returned no data');
    return data;
  } catch (error) {
    if (
      CombinedGraphQLErrors.is(error) &&
      error.errors.some((e) => e.extensions?.code === 'UNAUTHENTICATED')
    ) {
      redirect('/signin');
    }
    throw error;
  }
}
