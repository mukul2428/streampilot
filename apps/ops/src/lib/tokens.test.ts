import {
  discoveryFetch,
  logoutUrl,
  needsRefresh,
  oidcEndpoints,
  refreshTokens,
  tokensFrom,
} from './tokens';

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

  it('reads discovery from discoveryUrl when one is set', async () => {
    const { issuer, config, fetchMock } = provider(Response.json({ access_token: 'a2' }));
    const discoveryUrl = `http://keycloak.internal:8080/realms/sp-${String(issuerCount)}/.well-known/openid-configuration`;
    await refreshTokens(tokens, { ...config, discoveryUrl }, 0);
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls).toEqual([discoveryUrl, `${issuer}/protocol/openid-connect/token`]);
  });

  it('sends only the discovery request of Auth.js to the internal discovery url', async () => {
    const fetchMock = jest.fn((_url: string | URL) => Promise.resolve(Response.json({})));
    const internal = 'http://host.docker.internal:8080/realms/sp/.well-known/openid-configuration';
    const doFetch = discoveryFetch(internal, fetchMock as typeof fetch);
    await doFetch(new URL('http://localhost:8080/realms/sp/.well-known/openid-configuration'));
    await doFetch('http://host.docker.internal:8080/realms/sp/protocol/openid-connect/token', {
      method: 'POST',
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      internal,
      'http://host.docker.internal:8080/realms/sp/protocol/openid-connect/token',
    ]);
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
