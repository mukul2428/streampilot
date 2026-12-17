import NextAuth, { customFetch } from 'next-auth';
import Keycloak from 'next-auth/providers/keycloak';
import { serverEnv } from './lib/env';
import { discoveryFetch, needsRefresh, refreshTokens, tokensFrom } from './lib/tokens';

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * Auth.js (NextAuth v5): OIDC Authorization Code + PKCE against Keycloak.
 * Auth.js reads AUTH_SECRET and AUTH_KEYCLOAK_{ID,SECRET,ISSUER} from the environment.
 * Tokens live only in the encrypted, httpOnly session cookie; the session object
 * the browser can read carries no tokens. Server code reads them with getSessionInfo().
 */
export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Keycloak({
      checks: ['pkce', 'state'],
      // Discovery from an internal URL (Kubernetes); tokens are still checked against the
      // public issuer, AUTH_KEYCLOAK_ISSUER.
      ...(process.env.AUTH_KEYCLOAK_DISCOVERY_URL
        ? { [customFetch]: discoveryFetch(process.env.AUTH_KEYCLOAK_DISCOVERY_URL) }
        : {}),
    }),
  ],
  session: { strategy: 'jwt' },
  pages: { signIn: '/signin' },
  callbacks: {
    /**
     * Runs whenever the session is read (the proxy reads it on every request).
     * Returning null signs the user out.
     */
    async jwt({ token, account }) {
      if (account) {
        // Just signed in: keep the tokens Keycloak issued.
        if (!account.access_token) return null;
        return {
          ...token,
          accessToken: account.access_token,
          refreshToken: account.refresh_token,
          idToken: account.id_token,
          expiresAt: account.expires_at ?? nowSec() + 300,
        };
      }
      const tokens = tokensFrom(token);
      if (!tokens) return null;
      if (!needsRefresh(tokens, nowSec())) return token;
      try {
        const env = serverEnv();
        const refreshed = await refreshTokens(tokens, {
          issuer: env.AUTH_KEYCLOAK_ISSUER,
          discoveryUrl: env.AUTH_KEYCLOAK_DISCOVERY_URL,
          clientId: env.AUTH_KEYCLOAK_ID,
          clientSecret: env.AUTH_KEYCLOAK_SECRET,
        });
        return { ...token, ...refreshed };
      } catch {
        // Refresh token expired or revoked (e.g. signed out in Keycloak): sign out here too.
        return null;
      }
    },
  },
});
