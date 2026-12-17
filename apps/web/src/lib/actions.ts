'use server';

import { redirect } from 'next/navigation';
import { signIn, signOut } from '@/auth';
import { serverEnv } from './env';
import { getSessionInfo } from './session';
import { logoutUrl } from './tokens';
import { safeCallbackUrl } from './utils';

export async function signInAction(formData: FormData): Promise<void> {
  await signIn('keycloak', { redirectTo: safeCallbackUrl(formData.get('callbackUrl')) });
}

/**
 * Sign out of this app and of the identity provider (Keycloak or Cognito), so the next
 * sign-in asks for a password again.
 */
export async function signOutAction(): Promise<void> {
  const session = await getSessionInfo();
  await signOut({ redirect: false });
  const env = serverEnv();
  const config = {
    issuer: env.AUTH_KEYCLOAK_ISSUER,
    discoveryUrl: env.AUTH_KEYCLOAK_DISCOVERY_URL,
    clientId: env.AUTH_KEYCLOAK_ID,
  };
  redirect(await logoutUrl(config, `${env.AUTH_URL}/signin`, session?.idToken));
}
