import { SignJWT } from 'jose';
import { createInternalTokenVerifier, signInternalToken } from './internal-token';
import { AuthenticationError } from './oidc';
import { type Principal } from './principal';

const SECRET = 'test-secret-that-is-at-least-32-characters';

const principal: Principal = {
  userId: '11111111-1111-4111-8111-111111111111',
  username: 'viewer',
  email: 'viewer@streampilot.local',
  name: 'Viewer User',
  roles: ['viewer'],
};

describe('internal tokens', () => {
  it('round-trips a principal', async () => {
    const token = await signInternalToken(principal, { secret: SECRET });
    await expect(createInternalTokenVerifier(SECRET)(token)).resolves.toEqual(principal);
  });

  it('keeps optional fields optional', async () => {
    const minimal: Principal = { userId: 'u1', username: 'u1', roles: [] };
    const token = await signInternalToken(minimal, { secret: SECRET, issuer: 'playback' });
    await expect(createInternalTokenVerifier(SECRET)(token)).resolves.toEqual(minimal);
  });

  it('rejects a token signed with another secret', async () => {
    const token = await signInternalToken(principal, { secret: `${SECRET}-other` });
    await expect(createInternalTokenVerifier(SECRET)(token)).rejects.toThrow(AuthenticationError);
  });

  it('rejects an expired token', async () => {
    const token = await new SignJWT({ username: 'viewer', groups: ['viewer'] })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(principal.userId)
      .setAudience('streampilot-internal')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(SECRET));
    await expect(createInternalTokenVerifier(SECRET)(token)).rejects.toThrow('ERR_JWT_EXPIRED');
  });

  it('rejects a token without the internal audience', async () => {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(principal.userId)
      .setExpirationTime('1m')
      .sign(new TextEncoder().encode(SECRET));
    await expect(createInternalTokenVerifier(SECRET)(token)).rejects.toThrow(AuthenticationError);
  });

  it('refuses short secrets', async () => {
    expect(() => createInternalTokenVerifier('short')).toThrow('at least 32 characters');
    await expect(signInternalToken(principal, { secret: 'short' })).rejects.toThrow(
      'at least 32 characters',
    );
  });
});
