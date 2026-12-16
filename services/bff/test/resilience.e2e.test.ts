import 'reflect-metadata';
import {
  aiHandler,
  catalogHandler,
  entitlementHandler,
  startBff,
  type Bff,
  type Call,
  type Reply,
} from './support';

/**
 * Fault injection: the downstream stubs hang, drop connections, answer slowly or go down,
 * and the BFF must stay up and degrade the way it promises:
 *
 * - semantic search falls back to keyword search when the AI service fails, and its circuit
 *   breaker stops calling a dead AI service until a trial call succeeds again;
 * - the home page still renders when the entitlement service is down (titles locked, reason
 *   UNAVAILABLE) and when Redis stops answering (served without the cache);
 * - transient errors are retried, slow-but-healthy services are waited for.
 *
 * Client limits (services/bff/src/downstream/clients.ts): AI search 5 s timeout, 1 retry;
 * other services 2 s timeout, 2 retries. Breaker: opens at 50% failures once 10 calls were
 * made in 10 s, and lets one trial call through 10 s after opening.
 */

const SEARCH = '{ semanticSearch(query: "Title 2", first: 2) { matchedBy why title { slug } } }';
const KEYWORD_WHY = 'Matched by keyword (smart search is unavailable right now)';

const HOME = `{
  home(device: WEB) {
    slug
    items(first: 3) { edges { node { slug entitlement { entitled reason } } } }
  }
}`;

interface HomeRail {
  slug: string;
  items: {
    edges: { node: { slug: string; entitlement: { entitled: boolean; reason: string } } }[];
  };
}

async function timed<T>(run: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await run();
  return { result, ms: performance.now() - started };
}

describe('BFF under injected faults', () => {
  let bff: Bff;

  beforeAll(async () => {
    bff = await startBff();
  });

  afterAll(async () => {
    await bff.close();
  });

  beforeEach(async () => {
    for (const stub of Object.values(bff.stubs)) {
      await stub.inject(null);
      stub.calls.length = 0;
    }
    bff.stubs.ai.handler = aiHandler;
    bff.stubs.catalog.handler = catalogHandler;
    bff.stubs.entitlement.handler = entitlementHandler;
    await bff.admin.flushall();
  });

  describe('home page', () => {
    it('still renders when the entitlement service is down, with titles locked', async () => {
      await bff.stubs.entitlement.inject({ kind: 'down' });

      const res = await bff.gql(HOME).expect(200);

      expect(res.body.errors).toBeUndefined();
      const rails = res.body.data.home as HomeRail[];
      expect(rails.map((rail) => rail.slug)).toEqual(['trending-now', 'short-rail']);
      const entitlements = rails.flatMap((rail) =>
        rail.items.edges.map((edge) => edge.node.entitlement),
      );
      expect(entitlements.length).toBeGreaterThan(0);
      expect(entitlements).toEqual(
        entitlements.map(() => ({ entitled: false, reason: 'UNAVAILABLE' })),
      );
    });

    it('still renders when the entitlement service hangs, after its 2 s timeout', async () => {
      await bff.stubs.entitlement.inject({ kind: 'hang' });

      const { result: res, ms } = await timed(() => bff.gql(HOME).expect(200));

      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.home[0].items.edges[0].node.entitlement.reason).toBe('UNAVAILABLE');
      // 3 attempts × 2 s plus at most 2 backoffs of 500 ms: bounded, never stuck.
      expect(ms).toBeLessThan(8_000);
    }, 15_000);

    it('waits for a slow but healthy catalog rather than failing', async () => {
      await bff.stubs.catalog.inject({ kind: 'latency', ms: 800 });

      const res = await bff.gql(HOME).expect(200);

      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.home[0].items.edges).toHaveLength(3);
    });

    it('retries a catalog 503 and succeeds on the next attempt', async () => {
      let failures = 0;
      bff.stubs.catalog.handler = (call: Call): Reply => {
        if (call.path === '/collections' && failures === 0) {
          failures += 1;
          return { status: 503, body: { statusCode: 503, code: 'DEPENDENCY_UNAVAILABLE' } };
        }
        return catalogHandler(call);
      };

      const res = await bff.gql(HOME).expect(200);

      expect(res.body.errors).toBeUndefined();
      expect(failures).toBe(1);
      expect(bff.stubs.catalog.calls.filter((call) => call.path === '/collections')).toHaveLength(
        2,
      );
    });

    it('is served without the cache when Redis stops answering', async () => {
      // Pause every Redis client for 2 s: the app's 250 ms command timeout fires.
      await bff.admin.call('CLIENT', 'PAUSE', '2000', 'ALL');

      const { result: res, ms } = await timed(() => bff.gql(HOME).expect(200));

      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.home).toHaveLength(2);
      expect(ms).toBeLessThan(2_000);
      await new Promise((resolve) => setTimeout(resolve, 2_000)); // let the pause end
    }, 10_000);
  });

  // These run in order: they drive one circuit breaker (the AI search client) from closed to
  // open and back.
  describe('semantic search and the AI circuit breaker', () => {
    it('falls back to keyword search when the AI service hangs, within its timeout', async () => {
      await bff.stubs.ai.inject({ kind: 'hang' });

      const { result: res, ms } = await timed(() => bff.gql(SEARCH).expect(200));

      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.semanticSearch[0]).toEqual({
        matchedBy: ['KEYWORD'],
        why: KEYWORD_WHY,
        title: { slug: 'title-2' },
      });
      // 2 attempts × 5 s plus one backoff of at most 500 ms.
      expect(ms).toBeLessThan(12_000);
    }, 20_000);

    it('opens the breaker after repeated failures, then stops calling the AI service', async () => {
      await bff.stubs.ai.inject({ kind: 'reset' });

      // Each failing search makes 2 attempts; the breaker needs 10 calls before it may open.
      let opened = false;
      for (let attempt = 0; attempt < 10 && !opened; attempt++) {
        const callsBefore = bff.stubs.ai.calls.length;
        const res = await bff.gql(SEARCH).expect(200);
        expect(res.body.data.semanticSearch[0].matchedBy).toEqual(['KEYWORD']);
        opened = bff.stubs.ai.calls.length === callsBefore;
      }
      expect(opened).toBe(true);

      // With the breaker open, the AI service is not called and the fallback is immediate.
      await bff.stubs.ai.inject(null); // healthy again, but the breaker does not know yet
      bff.stubs.ai.calls.length = 0;
      const { result: res, ms } = await timed(() => bff.gql(SEARCH).expect(200));
      expect(res.body.data.semanticSearch[0].matchedBy).toEqual(['KEYWORD']);
      expect(bff.stubs.ai.calls.filter((call) => call.path === '/search/semantic')).toHaveLength(0);
      expect(ms).toBeLessThan(1_000);
    }, 30_000);

    it('lets a trial call through after 10 s and closes again when AI has recovered', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_500));

      const res = await bff.gql(SEARCH).expect(200);

      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.semanticSearch[0].matchedBy).not.toEqual(['KEYWORD']);
      expect(bff.stubs.ai.calls.filter((call) => call.path === '/search/semantic')).toHaveLength(1);
    }, 20_000);
  });
});
