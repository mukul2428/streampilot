import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { AuthenticationError, bearerToken, createAccessTokenVerifier } from './oidc';

const ISSUER_PATH = '/realms/streampilot';
const AUDIENCE = 'streampilot-api';

describe('createAccessTokenVerifier', () => {
  let server: Server;
  let issuer: string;
  let privateKey: CryptoKey;
  let jwk: JWK;
  let discoveryCalls = 0;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };

    // A minimal identity provider: discovery document + JWKS, like Keycloak serves.
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === `${ISSUER_PATH}/.well-known/openid-configuration`) {
        discoveryCalls += 1;
        res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/certs` }));
      } else if (req.url === `${ISSUER_PATH}/certs`) {
        res.end(JSON.stringify({ keys: [jwk] }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}${ISSUER_PATH}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  function token(
    claims: Record<string, unknown> = {},
    overrides: { exp?: string; aud?: string | null } = {},
  ) {
    const jwt = new SignJWT({
      preferred_username: 'editor',
      email: 'editor@streampilot.local',
      name: 'Editor User',
      groups: ['/viewer', 'editor', 'unknown-group'],
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setSubject('22222222-2222-4222-8222-222222222222')
      .setIssuer(issuer)
      .setIssuedAt()
      .setExpirationTime(overrides.exp ?? '5m');
    if (overrides.aud !== null) jwt.setAudience(overrides.aud ?? AUDIENCE);
    return jwt.sign(privateKey);
  }

  it('verifies a token via OIDC discovery and maps claims to a principal', async () => {
    const verify = createAccessTokenVerifier({ issuer, audience: AUDIENCE });

    await expect(verify(await token())).resolves.toEqual({
      userId: '22222222-2222-4222-8222-222222222222',
      username: 'editor',
      email: 'editor@streampilot.local',
      name: 'Editor User',
      roles: ['viewer', 'editor'],
    });
    // Keys are cached: a second token needs no new discovery.
    await verify(await token());
    expect(discoveryCalls).toBe(1);
  });

  it('fetches discovery from discoveryUrl but checks the public issuer', async () => {
    // A pod cannot reach the public issuer URL, only the identity provider's internal one.
    const publicIssuer = 'http://login.example.invalid/realms/streampilot';
    const verify = createAccessTokenVerifier({
      issuer: publicIssuer,
      discoveryUrl: `${issuer}/.well-known/openid-configuration`,
      audience: AUDIENCE,
    });
    const signed = await new SignJWT({ preferred_username: 'viewer' })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setSubject('33333333-3333-4333-8333-333333333333')
      .setIssuer(publicIssuer)
      .setAudience(AUDIENCE)
      .setExpirationTime('5m')
      .sign(privateKey);

    await expect(verify(signed)).resolves.toMatchObject({ username: 'viewer' });
    await expect(verify(await token())).rejects.toThrow(); // the internal URL is not the issuer
  });

  it('reads Cognito groups when there is no groups claim', async () => {
    const verify = createAccessTokenVerifier({ issuer, audience: AUDIENCE });
    const principal = await verify(
      await token({
        groups: undefined,
        'cognito:groups': ['admin'],
        preferred_username: undefined,
      }),
    );
    expect(principal.roles).toEqual(['admin']);
    expect(principal.username).toBe(principal.userId);
  });

  it('accepts a Cognito access token: client_id instead of aud, username claim', async () => {
    const verify = createAccessTokenVerifier({ issuer, audience: 'web-client, ops-client' });
    const principal = await verify(
      await token(
        {
          preferred_username: undefined,
          username: 'editor-on-cognito',
          token_use: 'access',
          client_id: 'ops-client',
          groups: undefined,
          'cognito:groups': ['editor'],
        },
        { aud: null },
      ),
    );
    expect(principal.username).toBe('editor-on-cognito');
    expect(principal.roles).toEqual(['editor']);
  });

  it.each([
    ['another client', { client_id: 'someone-else' }],
    ['an ID token', { client_id: 'web-client', token_use: 'id' }],
  ])('refuses a Cognito token for %s', async (_name, claims) => {
    const verify = createAccessTokenVerifier({ issuer, audience: ['web-client'] });
    const jwt = await token({ token_use: 'access', ...claims }, { aud: null });
    await expect(verify(jwt)).rejects.toThrow('not issued for this API');
  });

  it.each([
    ['an expired token', { exp: '-1m' }, 'ERR_JWT_EXPIRED'],
    ['a token for another audience', { aud: 'someone-else' }, 'not issued for this API'],
  ])('rejects %s', async (_name, overrides, code) => {
    const verify = createAccessTokenVerifier({ issuer, audience: AUDIENCE, clockToleranceSec: 0 });
    const jwt = await token({}, overrides);
    await expect(verify(jwt)).rejects.toThrow(AuthenticationError);
    await expect(verify(jwt)).rejects.toThrow(code);
  });

  it('rejects a token signed by an unknown key', async () => {
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setSubject('attacker')
      .setIssuer(issuer)
      .setAudience(AUDIENCE)
      .setExpirationTime('5m')
      .sign(other.privateKey);
    const verify = createAccessTokenVerifier({ issuer, audience: AUDIENCE });
    await expect(verify(forged)).rejects.toThrow(AuthenticationError);
  });

  it('fails clearly when discovery fails, and retries on the next call', async () => {
    const verify = createAccessTokenVerifier({
      issuer: `${issuer}-missing`,
      audience: AUDIENCE,
    });
    const jwt = await token();
    await expect(verify(jwt)).rejects.toThrow('OIDC discovery failed: HTTP 404');
    await expect(verify(jwt)).rejects.toThrow('OIDC discovery failed: HTTP 404');
  });

  it('rejects a discovery document without jwks_uri', async () => {
    const fakeFetch = (() =>
      Promise.resolve(new Response('{}', { status: 200 }))) as unknown as typeof fetch;
    const verify = createAccessTokenVerifier({ issuer, audience: AUDIENCE, fetch: fakeFetch });
    await expect(verify(await token())).rejects.toThrow('has no jwks_uri');
  });
});

describe('bearerToken', () => {
  it.each([
    ['Bearer abc.def.ghi', 'abc.def.ghi'],
    ['bearer   abc', 'abc'],
    ['Basic abc', undefined],
    ['Bearer', undefined],
    [undefined, undefined],
  ])('%s → %s', (header, expected) => {
    expect(bearerToken(header)).toBe(expected);
  });
});
