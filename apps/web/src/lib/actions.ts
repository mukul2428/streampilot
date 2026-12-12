'use server';

import { redirect } from 'next/navigation';
import { signIn, signOut } from '@/auth';
import { serverEnv } from './env';
import { getSessionInfo } from './session';
import { keycloakLogoutUrl } from './tokens';
import { safeCallbackUrl } from './utils';

export async function signInAction(formData: FormData): Promise<void> {
  await signIn('keycloak', { redirectTo: safeCallbackUrl(formData.get('callbackUrl')) });
}

/** Sign out of this app and of Keycloak, so the next sign-in asks for a password again. */
export async function signOutAction(): Promise<void> {
  const session = await getSessionInfo();
  await signOut({ redirect: false });
  const env = serverEnv();
  redirect(keycloakLogoutUrl(env.AUTH_KEYCLOAK_ISSUER, `${env.AUTH_URL}/signin`, session?.idToken));
}
