import { CombinedGraphQLErrors, ServerError } from '@apollo/client';
import { deviceName, isDeviceId, newDeviceId } from './device';
import { deviceIdFor } from './device-server';
import { problemFrom } from './errors';
import { logoutUrl, needsRefresh, oidcEndpoints, refreshTokens, tokensFrom } from './tokens';
import { formatDuration, parseSearchParams, safeCallbackUrl } from './utils';

jest.mock('next/headers', () => ({ cookies: jest.fn() }));

describe('tokens', () => {
  const tokens = { accessToken: 'a1', refreshToken: 'r1', idToken: 'i1', expiresAt: 1000 };
  let issuerCount = 0;

  /**
   * A fake identity provider: discovery plus a token endpoint answering `tokenResponse`.
   * Each call uses a new issuer, since discovery is cached per issuer.
   */
  function provider(tokenResponse?: Response, kind: 'keycloak' | 'cognito' = 'keycloak') {
    issuerCount += 1;
    const issuer = `http://idp-${String(issuerCount)}/realms/sp`;
    const discovery =
      kind === 'keycloak'
        ? {
            token_endpoint: `${issuer}/protocol/openid-connect/token`,
            end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
          }
        : { token_endpoint: 'https://sp.auth.us-east-1.amazoncognito.com/oauth2/token' };
    const fetchMock = jest.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/.well-known/openid-configuration')
          ? Response.json(discovery)
          : (tokenResponse ?? Response.json({}, { status: 500 })),
      ),
    );
    const config = { issuer, clientId: 'web', clientSecret: 's', fetch: fetchMock as typeof fetch };
    return { issuer, config, fetchMock };
  }

  it('reads tokens out of an Auth.js JWT', () => {
    expect(tokensFrom({ ...tokens, sub: 'u' })).toEqual(tokens);
    expect(tokensFrom({ accessToken: 'a1' })).toBeNull();
  });

  it('refreshes 30 seconds before expiry', () => {
    expect(needsRefresh(tokens, 960)).toBe(false);
    expect(needsRefresh(tokens, 970)).toBe(true);
  });

  it('trades the refresh token at the token endpoint the issuer publishes', async () => {
    const { issuer, config, fetchMock } = provider(
      Response.json({ access_token: 'a2', refresh_token: 'r2', expires_in: 300 }),
    );
    const refreshed = await refreshTokens(tokens, config, 2000);
    expect(refreshed).toEqual({
      accessToken: 'a2',
      refreshToken: 'r2',
      idToken: 'i1',
      expiresAt: 2300,
    });
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe(`${issuer}/protocol/openid-connect/token`);
    expect((init.body as URLSearchParams).get('grant_type')).toBe('refresh_token');
  });

  it('keeps the old refresh token when the issuer does not rotate it', async () => {
    const { config } = provider(Response.json({ access_token: 'a2' }));
    const refreshed = await refreshTokens(tokens, config, 0);
    expect(refreshed.refreshToken).toBe('r1');
  });

  it('fails when the refresh token is no longer valid', async () => {
    const { config } = provider(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refreshTokens(tokens, config)).rejects.toThrow('invalid_grant');
    await expect(refreshTokens({ accessToken: 'a', expiresAt: 0 }, config)).rejects.toThrow(
      'No refresh token',
    );
  });

  it('fails clearly when discovery fails, and tries again next time', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response('', { status: 404 }));
    const config = { issuer: 'http://down/realms/sp', clientId: 'web', fetch: fetchMock };
    await expect(oidcEndpoints(config.issuer, fetchMock)).rejects.toThrow('HTTP 404');
    await expect(oidcEndpoints(config.issuer, fetchMock)).rejects.toThrow('HTTP 404');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('logs out through the end-session endpoint (Keycloak)', async () => {
    const { issuer, config } = provider();
    const url = new URL(await logoutUrl(config, 'http://app/signin', 'i1'));
    expect(url.toString().startsWith(`${issuer}/protocol/openid-connect/logout?`)).toBe(true);
    expect(url.searchParams.get('id_token_hint')).toBe('i1');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('http://app/signin');
  });

  it("logs out through Cognito's /logout when there is no end-session endpoint", async () => {
    const { config } = provider(undefined, 'cognito');
    const url = new URL(await logoutUrl(config, 'http://app/signin'));
    expect(url.origin + url.pathname).toBe('https://sp.auth.us-east-1.amazoncognito.com/logout');
    expect(url.searchParams.get('client_id')).toBe('web');
    expect(url.searchParams.get('logout_uri')).toBe('http://app/signin');
  });
});

describe('devices', () => {
  it('creates ids the entitlement service accepts', () => {
    const id = newDeviceId();
    expect(isDeviceId(id)).toBe(true);
    expect(isDeviceId('short')).toBe(false);
    expect(isDeviceId(undefined)).toBe(false);
  });

  it('gives each user on a shared browser their own stable device id', () => {
    const a = deviceIdFor('web-browser-1', 'user-a');
    expect(deviceIdFor('web-browser-1', 'user-a')).toBe(a);
    expect(deviceIdFor('web-browser-1', 'user-b')).not.toBe(a);
    expect(isDeviceId(a)).toBe(true);
  });

  it('names a device after its browser and OS', () => {
    const mac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    expect(deviceName(mac)).toBe('Chrome on macOS');
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Safari/604.1')).toBe(
      'Safari on iOS',
    );
    expect(deviceName('curl/8')).toBe('Browser on unknown OS');
  });
});

describe('problemFrom', () => {
  const graphqlError = (code: string, details?: object, message = 'msg') =>
    new CombinedGraphQLErrors({ errors: [{ message, extensions: { code, details } }] });

  it('lists the devices already streaming when the concurrency limit is hit', () => {
    const problem = problemFrom(
      graphqlError(
        'CONCURRENCY_LIMIT_REACHED',
        {
          plan: 'BASIC',
          maxStreams: 2,
          activeStreams: [
            { titleId: 't', deviceId: 'd1', deviceName: 'Living room TV', startedAt: '' },
            { titleId: 't', deviceId: 'd2', startedAt: '' },
          ],
        },
        'Your BASIC plan allows 2 stream(s) at a time',
      ),
    );
    expect(problem.title).toBe('Too many streams');
    expect(problem.message).toContain('Watching now on: Living room TV, d2.');
    expect(problem.action?.href).toBe('/devices');
  });

  it('names the plan when a title is not included', () => {
    expect(problemFrom(graphqlError('NOT_ENTITLED', { plan: 'FREE' })).message).toBe(
      'Your FREE plan does not include this title.',
    );
  });

  it('sends signed-out users to sign in', () => {
    expect(problemFrom(graphqlError('UNAUTHENTICATED')).action?.href).toBe('/signin');
    const unauthorized = new ServerError('Unauthorized', {
      response: new Response(null, { status: 401 }),
      bodyText: '',
    });
    expect(problemFrom(unauthorized).code).toBe('UNAUTHENTICATED');
  });

  it('treats network failures as a temporary outage', () => {
    expect(problemFrom(new TypeError('fetch failed')).title).toBe('Service unavailable');
    expect(problemFrom(graphqlError('DEPENDENCY_UNAVAILABLE')).title).toBe('Service unavailable');
  });

  it('falls back to the server message for unknown codes', () => {
    expect(problemFrom(graphqlError('SOMETHING_NEW', undefined, 'Details here'))).toEqual({
      code: 'SOMETHING_NEW',
      title: 'Something went wrong',
      message: 'Details here',
    });
  });
});

describe('utils', () => {
  it('only allows same-site callback paths', () => {
    expect(safeCallbackUrl('/watch/x?y=1')).toBe('/watch/x?y=1');
    expect(safeCallbackUrl('//evil.example')).toBe('/');
    expect(safeCallbackUrl('/\\evil.example')).toBe('/');
    expect(safeCallbackUrl('https://evil.example')).toBe('/');
    expect(safeCallbackUrl('/signin')).toBe('/');
    expect(safeCallbackUrl(undefined)).toBe('/');
  });

  it('reads the search query and mode', () => {
    expect(parseSearchParams('  dark thriller ', undefined)).toEqual({
      query: 'dark thriller',
      mode: 'semantic',
    });
    expect(parseSearchParams('heist', 'keyword')).toEqual({ query: 'heist', mode: 'keyword' });
    expect(parseSearchParams(['a', 'b'], 'other')).toEqual({ query: '', mode: 'semantic' });
    expect(parseSearchParams('x'.repeat(300), 'keyword').query).toHaveLength(100);
    expect(parseSearchParams('x'.repeat(300), undefined).query).toHaveLength(200);
  });

  it('formats durations', () => {
    expect(formatDuration(5400)).toBe('1h 30m');
    expect(formatDuration(1500)).toBe('25m');
    expect(formatDuration(null)).toBeNull();
  });
});
