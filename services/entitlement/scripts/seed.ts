/**
 * Seed demo plans and grants for the Keycloak demo users (see @streampilot/seed-data):
 * viewer = BASIC (2 streams), editor/admin = PREMIUM (4), free = FREE with a few promo titles.
 * Idempotent: profiles keep their device counts, grants are overwritten.
 */
import { buildCatalog, DEMO_USERS, demoTitleGrants } from '@streampilot/seed-data';
import { loadEnv } from '@streampilot/config';
import { entitlementEnvSchema } from '../src/env';
import { createDocumentClient, EntitlementRepository } from '../src/repository';

async function main(): Promise<void> {
  const env = loadEnv(entitlementEnvSchema);
  const db = createDocumentClient({
    region: env.AWS_REGION,
    ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
  });
  const repository = new EntitlementRepository(db, env.ENTITLEMENT_TABLE);
  const createdAt = new Date('2026-01-01T00:00:00Z').toISOString();

  for (const user of DEMO_USERS) {
    await repository.putProfile({
      userId: user.userId,
      plan: user.plan,
      country: user.country,
      createdAt,
    });
  }
  const grants = demoTitleGrants(buildCatalog());
  for (const grant of grants) {
    await repository.putGrant(grant.userId, {
      titleId: grant.titleId,
      grantType: grant.grantType,
      validFrom: createdAt,
    });
  }
  console.log(
    `Seeded ${DEMO_USERS.length} profiles (${DEMO_USERS.map((user) => `${user.username}=${user.plan}`).join(', ')}) and ${grants.length} promo grants`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
