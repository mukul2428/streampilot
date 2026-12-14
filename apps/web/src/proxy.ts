import { NextResponse } from 'next/server';
import { auth } from './auth';
import { DEVICE_COOKIE, isDeviceId, newDeviceId } from './lib/device';

const ONE_YEAR_SEC = 365 * 24 * 60 * 60;

/**
 * Runs before every page and API request (Next.js 16 "proxy", formerly middleware):
 *  - reading the session here refreshes an expiring access token and stores it;
 *  - signed-out visitors go to /signin (API calls get a GraphQL-shaped 401 instead);
 *  - every browser gets a device id cookie, used to register it for playback.
 */
export const proxy = auth((request) => {
  const { pathname, search } = request.nextUrl;
  const signedIn = request.auth !== null;

  if (!signedIn && pathname.startsWith('/api/')) {
    return NextResponse.json({
      errors: [{ message: 'Please sign in again', extensions: { code: 'UNAUTHENTICATED' } }],
    });
  }
  if (!signedIn && pathname !== '/signin') {
    const signInUrl = new URL('/signin', request.nextUrl);
    signInUrl.searchParams.set('callbackUrl', `${pathname}${search}`);
    return NextResponse.redirect(signInUrl);
  }
  if (signedIn && pathname === '/signin') {
    return NextResponse.redirect(new URL('/', request.nextUrl));
  }

  const response = NextResponse.next();
  if (!isDeviceId(request.cookies.get(DEVICE_COOKIE)?.value)) {
    response.cookies.set(DEVICE_COOKIE, newDeviceId(), {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
      path: '/',
      maxAge: ONE_YEAR_SEC,
    });
  }
  return response;
});

export const config = {
  // Everything except Auth.js's own routes, the health check and static assets.
  matcher: ['/((?!api/auth|api/health|_next/static|_next/image|favicon.ico).*)'],
};
