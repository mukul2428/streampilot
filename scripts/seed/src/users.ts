import { type CatalogSeed } from './catalog';

export type Plan = 'FREE' | 'BASIC' | 'PREMIUM';

export interface DemoUser {
  /** Matches the user's fixed id in docker/keycloak/streampilot-realm.json. */
  userId: string;
  username: string;
  plan: Plan;
  country: string;
}

/** The Keycloak demo users (password = username) and the plan each one is on. */
export const DEMO_USERS: readonly DemoUser[] = [
  {
    userId: '11111111-1111-4111-8111-111111111111',
    username: 'viewer',
    plan: 'BASIC',
    country: 'IN',
  },
  {
    userId: '22222222-2222-4222-8222-222222222222',
    username: 'editor',
    plan: 'PREMIUM',
    country: 'IN',
  },
  {
    userId: '33333333-3333-4333-8333-333333333333',
    username: 'admin',
    plan: 'PREMIUM',
    country: 'IN',
  },
  { userId: '44444444-4444-4444-8444-444444444444', username: 'free', plan: 'FREE', country: 'IN' },
];

export interface DemoTitleGrant {
  userId: string;
  titleId: string;
  grantType: 'PROMO';
}

/**
 * The FREE user has no plan grant, so most titles say "Upgrade". A few promotional
 * grants (the start of the Trending rail) let the demo show both outcomes.
 */
export function demoTitleGrants(catalog: CatalogSeed, count = 8): DemoTitleGrant[] {
  const free = DEMO_USERS.find((user) => user.plan === 'FREE');
  const trending = catalog.collections.find((collection) => collection.slug === 'trending-now');
  if (!free || !trending) return [];
  return trending.titleIds.slice(0, count).map((titleId) => ({
    userId: free.userId,
    titleId,
    grantType: 'PROMO',
  }));
}
