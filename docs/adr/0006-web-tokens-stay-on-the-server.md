# ADR 0006: The web app keeps OAuth tokens on the server

- Status: accepted
- Date: 2026-12-12

## Context

The viewer app (Next.js App Router) signs users in with Auth.js (NextAuth v5) against Keycloak
(Authorization Code + PKCE). Server components and the browser both call the BFF. A common
Auth.js pattern copies the access token into the session object, but anything in the session
is readable from browser JavaScript through `/api/auth/session`.

## Decision

- Tokens (access, refresh, ID) live only in the encrypted, httpOnly session cookie.
  The session object holds no tokens.
- Server components read the token on the server (`getSessionInfo()`) and call the BFF directly.
- The browser calls `/api/graphql`, a route handler that adds the token and forwards the
  request unchanged. It holds no business logic, so "Next.js only talks to the BFF over
  GraphQL" still holds. It accepts only same-origin `application/json` POSTs (CSRF defence in
  depth, beside the `SameSite=Lax` cookie).
- The Next.js proxy (formerly middleware) reads the session on every request. That refreshes
  an access token about to expire (Keycloak access tokens live 5 minutes) and stores the new one.
  If the refresh fails, the user is signed out.
- Sign-out also ends the Keycloak session (end-session endpoint), so switching demo users
  asks for a password.
- Linting uses `@next/eslint-plugin-next` and `eslint-plugin-react-hooks` directly on top of the
  shared strict config. `eslint-config-next` is not used, because it bundles plugins that do not
  support ESLint 10 yet.

## Consequences

- An XSS bug in the web app cannot read the user's token. It can still act as the user while
  the page is open, which is the case with any cookie session.
- Browser calls take one extra hop (browser to Next.js to BFF) on the same machine or region.
- The cookie holds three tokens, so Auth.js splits it into chunks. This is handled
  transparently.
