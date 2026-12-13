import { EnvValidationError } from '@streampilot/config';
import { loadHttpEnv, loadStdioEnv } from '../src/env';

const BASE = {
  CATALOG_URL: 'http://localhost:4001',
  AI_URL: 'http://localhost:8000',
  WORKFLOW_URL: 'http://localhost:4004',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(32),
};

describe('env', () => {
  it('fills stdio defaults', () => {
    expect(loadStdioEnv(BASE)).toMatchObject({
      MCP_STDIO_ROLE: 'editor',
      REQUEST_TIMEOUT_MS: 10_000,
    });
  });

  it('fills HTTP defaults and parses the host allow-list', () => {
    const env = loadHttpEnv({
      ...BASE,
      OIDC_ISSUER_URL: 'http://localhost:8080/realms/streampilot',
      OIDC_AUDIENCE: 'streampilot-api',
      MCP_ALLOWED_HOSTS: 'localhost, mcp.internal',
    });
    expect(env).toMatchObject({
      PORT: 4005,
      HOST: '127.0.0.1',
      MCP_ALLOWED_HOSTS: ['localhost', 'mcp.internal'],
    });
  });

  it('refuses a short secret and a missing issuer', () => {
    expect(() => loadStdioEnv({ ...BASE, INTERNAL_TOKEN_SECRET: 'short' })).toThrow(
      EnvValidationError,
    );
    expect(() => loadHttpEnv(BASE)).toThrow(/OIDC_ISSUER_URL/);
  });
});
