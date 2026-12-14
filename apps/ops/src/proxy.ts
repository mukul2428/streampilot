import { NextResponse } from 'next/server';
import { auth } from './auth';

/**
 * Runs before every page and API request (Next.js 16 "proxy", formerly middleware):
 * reading the session refreshes an expiring access token; signed-out visitors go to
 * /signin, and API calls get a 401 instead.
 */
export const proxy = auth((request) => {
  const { pathname, search } = request.nextUrl;
  const signedIn = request.auth !== null;

  if (!signedIn && pathname.startsWith('/api/')) {
    return NextResponse.json(
      { statusCode: 401, code: 'UNAUTHENTICATED', message: 'Please sign in again' },
      { status: 401 },
    );
  }
  if (!signedIn && pathname !== '/signin') {
    const signInUrl = new URL('/signin', request.nextUrl);
    signInUrl.searchParams.set('callbackUrl', `${pathname}${search}`);
    return NextResponse.redirect(signInUrl);
  }
  if (signedIn && pathname === '/signin') {
    return NextResponse.redirect(new URL('/', request.nextUrl));
  }
  return NextResponse.next();
});

export const config = {
  // Everything except Auth.js's own routes, the health check and static assets.
  matcher: ['/((?!api/auth|api/health|_next/static|_next/image|favicon.ico).*)'],
};
