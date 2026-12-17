import { commaSeparatedList, loadEnv } from '@streampilot/config';
import { ROLES } from '@streampilot/auth/core';
import { z } from 'zod';

/** Settings both transports need: where the services are and how to sign calls to them. */
export const stdioEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CATALOG_URL: z.url(),
  AI_URL: z.url(),
  WORKFLOW_URL: z.url(),
  INTERNAL_TOKEN_SECRET: z.string().min(32),
  /** Downstream calls that take longer than this fail as DEPENDENCY_UNAVAILABLE. */
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  /**
   * The role of the local stdio identity. Whoever can start the process already has
   * the secret, so this is a convenience, not a security boundary; `viewer` hides
   * the analytics tools.
   */
  MCP_STDIO_ROLE: z.enum(ROLES).default('editor'),
});

/** The HTTP transport also verifies the caller's Keycloak access token. */
export const httpEnvSchema = stdioEnvSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65_535).default(4005),
  /** Loopback by default: put a gateway with TLS in front before exposing it. */
  HOST: z.string().min(1).default('127.0.0.1'),
  OIDC_ISSUER_URL: z.url(),
  OIDC_AUDIENCE: z.string().min(1),
  /** Only when the issuer's public URL is unreachable from here (Kubernetes): its internal one. */
  OIDC_DISCOVERY_URL: z.url().optional(),
  /** Hostnames accepted in Host and Origin headers (DNS-rebinding protection). */
  MCP_ALLOWED_HOSTS: commaSeparatedList.default(['localhost', '127.0.0.1', '[::1]']),
});

export type StdioEnv = z.infer<typeof stdioEnvSchema>;
export type HttpEnv = z.infer<typeof httpEnvSchema>;

export const loadStdioEnv = (source = process.env): StdioEnv => loadEnv(stdioEnvSchema, source);
export const loadHttpEnv = (source = process.env): HttpEnv => loadEnv(httpEnvSchema, source);
