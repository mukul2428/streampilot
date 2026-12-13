import { keycloakLogoutUrl, needsRefresh, refreshTokens, tokensFrom } from './tokens';

jest.mock('next/headers', () => ({ cookies: jest.fn() }));

describe('tokens', () => {
  const tokens = { accessToken: 'a1', refreshToken: 'r1', idToken: 'i1', expiresAt: 1000 };
  const config = { issuer: 'http://kc/realms/sp', clientId: 'web', clientSecret: 's' };

  it('reads tokens out of an Auth.js JWT', () => {
    expect(tokensFrom({ ...tokens, sub: 'u' })).toEqual(tokens);
    expect(tokensFrom({ accessToken: 'a1' })).toBeNull();
  });

  it('refreshes 30 seconds before expiry', () => {
    expect(needsRefresh(tokens, 960)).toBe(false);
    expect(needsRefresh(tokens, 970)).toBe(true);
  });

  it('trades the refresh token for new tokens', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(
        Response.json({ access_token: 'a2', refresh_token: 'r2', expires_in: 300 }),
      );
    const refreshed = await refreshTokens(tokens, { ...config, fetch: fetchMock }, 2000);
    expect(refreshed).toEqual({
      accessToken: 'a2',
      refreshToken: 'r2',
      idToken: 'i1',
      expiresAt: 2300,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://kc/realms/sp/protocol/openid-connect/token');
    expect((init.body as URLSearchParams).get('grant_type')).toBe('refresh_token');
  });

  it('keeps the old refresh token when Keycloak does not rotate it', async () => {
    const fetchMock = jest.fn().mockResolvedValue(Response.json({ access_token: 'a2' }));
    const refreshed = await refreshTokens(tokens, { ...config, fetch: fetchMock }, 0);
    expect(refreshed.refreshToken).toBe('r1');
  });

  it('fails when the refresh token is no longer valid', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refreshTokens(tokens, { ...config, fetch: fetchMock })).rejects.toThrow(
      'invalid_grant',
    );
    await expect(refreshTokens({ accessToken: 'a', expiresAt: 0 }, config)).rejects.toThrow(
      'No refresh token',
    );
  });

  it('builds the Keycloak logout URL', () => {
    const url = new URL(keycloakLogoutUrl(config.issuer, 'http://app/signin', 'i1'));
    expect(url.pathname).toBe('/realms/sp/protocol/openid-connect/logout');
    expect(url.searchParams.get('id_token_hint')).toBe('i1');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('http://app/signin');
  });
});
