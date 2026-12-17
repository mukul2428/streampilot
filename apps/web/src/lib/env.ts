import { z } from 'zod';

const serverEnvSchema = z.object({
  BFF_GRAPHQL_URL: z.url(),
  AUTH_URL: z.url(),
  AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
  AUTH_KEYCLOAK_ISSUER: z.url(),
  /** Only when the issuer's public URL is unreachable from the server (Kubernetes). */
  AUTH_KEYCLOAK_DISCOVERY_URL: z.url().optional(),
  AUTH_KEYCLOAK_ID: z.string().min(1),
  AUTH_KEYCLOAK_SECRET: z.string().min(1),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cached: ServerEnv | undefined;

/**
 * Server-side settings, validated on first use (not at import, so `next build`
 * does not need them). Never import this from a client component.
 */
export function serverEnv(): ServerEnv {
  if (cached) return cached;
  const parsed = serverEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`Invalid web app environment:\n  ${problems.join('\n  ')}`);
  }
  cached = parsed.data;
  return cached;
}
