import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { createInternalTokenVerifier, INTERNAL_TOKEN_HEADER } from '@streampilot/auth';
import { type Redis } from 'ioredis';
import { generateKeyPair, type CryptoKey } from 'jose';
import request from 'supertest';
import {
  type Bff,
  type Stub,
  SECRET,
  USER_ID,
  startBff,
  titleId,
  SERIES_ID,
  aiHandler,
  playbackHandler,
  THREAD_ID,
  SSE_BODY,
} from './support';

// ---- the suite ----------------------------------------------------------------

describe('BFF GraphQL', () => {
  let bff: Bff;
  let admin: Redis;
  let app: INestApplication;
  let catalog: Stub;
  let entitlement: Stub;
  let playback: Stub;
  let ai: Stub;
  let workflow: Stub;
  let signingKey: CryptoKey;
  let token: string;

  const signToken = (key: CryptoKey, claims?: Record<string, unknown>) =>
    bff.signToken(key, claims);
  const gql = (query: string, variables?: object, bearer: string | null = token) =>
    bff.gql(query, variables, bearer);

  const resetCalls = () => {
    for (const stub of [catalog, entitlement, playback, ai, workflow]) stub.calls.length = 0;
    ai.handler = aiHandler;
  };

  beforeAll(async () => {
    bff = await startBff();
    ({ app, admin, signingKey, token } = bff);
    ({ catalog, entitlement, playback, ai, workflow } = bff.stubs);
  });

  afterAll(async () => {
    await bff.close();
  });

  beforeEach(async () => {
    resetCalls();
    await admin.flushall();
  });

  describe('authentication', () => {
    it('rejects a request without a token', async () => {
      const res = await gql('{ me { id } }', undefined, null).expect(200);
      expect(res.body.errors[0].extensions.code).toBe('UNAUTHENTICATED');
      expect(entitlement.calls).toHaveLength(0);
    });

    it('rejects a token signed by another key', async () => {
      const { privateKey } = await generateKeyPair('RS256');
      const forged = await signToken(privateKey);
      const res = await gql('{ me { id } }', undefined, forged).expect(200);
      expect(res.body.errors[0].extensions.code).toBe('UNAUTHENTICATED');
    });

    it('leaves the health checks public', async () => {
      const res = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(res.body.checks.redis.status).toBe('up');
    });

    it('calls services with a short-lived internal token for the signed-in user', async () => {
      const res = await gql('{ me { id username plan maxStreams roles } }').expect(200);
      expect(res.body.data.me).toEqual({
        id: USER_ID,
        username: 'viewer',
        plan: 'BASIC',
        maxStreams: 2,
        roles: ['viewer'],
      });
      const forwarded = entitlement.calls[0]?.headers[INTERNAL_TOKEN_HEADER];
      const principal = await createInternalTokenVerifier(SECRET)(String(forwarded));
      expect(principal.userId).toBe(USER_ID);
      // The user's own access token is never passed downstream.
      expect(entitlement.calls[0]?.headers.authorization).toBeUndefined();
    });
  });

  describe('home', () => {
    const HOME = `query Home($device: DeviceType!, $first: Int!) {
      home(device: $device) {
        slug
        items(first: $first) {
          totalCount
          pageInfo { hasNextPage endCursor }
          edges { node { id poster(device: $device) { url width height } entitlement { entitled reason } } }
        }
      }
    }`;

    it('returns rails for the device, with sized images and entitlement', async () => {
      const res = await gql(HOME, { device: 'WEB', first: 5 }).expect(200);
      expect(res.body.errors).toBeUndefined();
      const rails = res.body.data.home;
      expect(rails.map((r: { slug: string }) => r.slug)).toEqual(['trending-now', 'short-rail']);
      expect(rails[0].items.totalCount).toBe(30);
      expect(rails[0].items.pageInfo.hasNextPage).toBe(true);
      expect(rails[0].items.edges[0].node.poster).toEqual({
        url: 'https://picsum.photos/seed/title-1-poster/300/450',
        width: 300,
        height: 450,
      });
      expect(rails[0].items.edges[0].node.entitlement).toEqual({
        entitled: true,
        reason: 'SUBSCRIPTION',
      });
      expect(rails[0].items.edges[1].node.entitlement).toEqual({
        entitled: false,
        reason: 'UPGRADE_REQUIRED',
      });
      expect(rails[1].items.pageInfo.hasNextPage).toBe(false);
    });

    it('batches titles and entitlement into one call each across all rails (DataLoader)', async () => {
      await gql(HOME, { device: 'WEB', first: 5 }).expect(200);
      const titleCalls = catalog.calls.filter((c) => c.path === '/titles');
      expect(titleCalls).toHaveLength(1);
      // The two rails overlap on titles 1-3; each id is fetched once.
      expect(titleCalls[0]?.query.get('ids')?.split(',')).toHaveLength(5);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('clamps page size to the device limit and serves smaller artwork on mobile', async () => {
      const res = await gql(HOME, { device: 'MOBILE', first: 50 }).expect(200);
      const rails = res.body.data.home;
      expect(rails.map((r: { slug: string }) => r.slug)).toEqual(['trending-now']);
      expect(rails[0].items.edges).toHaveLength(12);
      expect(rails[0].items.edges[0].node.poster.width).toBe(200);
    });

    it('pages through a rail with the end cursor', async () => {
      const first = await gql(HOME, { device: 'WEB', first: 10 }).expect(200);
      const cursor = first.body.data.home[0].items.pageInfo.endCursor;
      const res = await gql(
        `query($after: String) { home(device: WEB) { items(first: 10, after: $after) { edges { node { id } } } } }`,
        { after: cursor },
      ).expect(200);
      expect(res.body.data.home[0].items.edges[0].node.id).toBe(titleId(11));
    });

    it('caches the rail layout per device in Redis', async () => {
      await gql(HOME, { device: 'WEB', first: 1 }).expect(200);
      await gql(HOME, { device: 'WEB', first: 1 }).expect(200);
      expect(catalog.calls.filter((c) => c.path === '/collections')).toHaveLength(1);
      // Entitlement is per user and is never cached.
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(2);

      await gql(HOME, { device: 'SMART_TV', first: 1 }).expect(200);
      expect(catalog.calls.filter((c) => c.path === '/collections')).toHaveLength(2);
    });

    it('rejects an invalid cursor with a stable code', async () => {
      const res = await gql('{ home(device: WEB) { items(after: "bogus") { totalCount } } }');
      expect(res.body.errors[0].extensions.code).toBe('INVALID_CURSOR');
    });
  });

  describe('title', () => {
    it('returns null for an unknown slug', async () => {
      const res = await gql('{ title(slug: "nope") { id } }').expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.title).toBeNull();
    });

    it('checks an episode against its series, so a series grant covers its episodes', async () => {
      const res = await gql(
        '{ title(slug: "a-series-s1e1") { type synopsis(length: SHORT) entitlement { reason } } }',
      ).expect(200);
      expect(res.body.data.title).toEqual({
        type: 'EPISODE',
        synopsis: 'Short 901.',
        entitlement: { reason: 'GRANT' },
      });
      const check = entitlement.calls.find((c) => c.path === '/check');
      expect((check?.body as { titleIds: string[] }).titleIds).toEqual([SERIES_ID]);
    });
  });

  describe('viewer flows', () => {
    it('searches, priming titles so their entitlement is checked in one batch', async () => {
      const res = await gql(
        '{ search(query: " Title 1", first: 5) { query totalCount items { slug entitlement { entitled } } } }',
      ).expect(200);
      expect(res.body.data.search.query).toBe('Title 1');
      expect(res.body.data.search.items).toHaveLength(5);
      expect(catalog.calls.find((c) => c.path === '/titles/search')?.query.get('limit')).toBe('5');
      // Search results are primed into the DataLoader: no second catalog lookup.
      expect(catalog.calls.filter((c) => c.path === '/titles')).toHaveLength(0);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('searches by meaning, hydrating titles in one batch and dropping unpublished ones', async () => {
      const res = await gql(
        '{ semanticSearch(query: "  a quiet drama  ", first: 3) { score matchedBy why title { slug entitlement { entitled } } } }',
      ).expect(200);
      expect(res.body.data.semanticSearch).toEqual([
        {
          score: 0.032,
          matchedBy: ['VECTOR', 'KEYWORD'],
          why: 'Matches Drama',
          title: { slug: 'title-3', entitlement: { entitled: true } },
        },
        {
          score: 0.015,
          matchedBy: ['VECTOR'],
          why: 'Close in meaning',
          title: { slug: 'title-5', entitlement: { entitled: true } },
        },
      ]);
      const call = ai.calls.find((c) => c.path === '/search/semantic');
      expect(call?.body).toEqual({ query: 'a quiet drama', limit: 3 });
      expect(call?.headers[INTERNAL_TOKEN_HEADER]).toBeTruthy();
      expect(catalog.calls.filter((c) => c.path === '/titles')).toHaveLength(1);
      expect(entitlement.calls.filter((c) => c.path === '/check')).toHaveLength(1);
    });

    it('falls back to keyword search when the AI service fails', async () => {
      ai.handler = () => ({
        status: 503,
        body: { statusCode: 503, code: 'DEPENDENCY_UNAVAILABLE' },
      });
      const res = await gql(
        '{ semanticSearch(query: "Title 2", first: 2) { matchedBy why title { slug } } }',
      ).expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.semanticSearch).toEqual([
        {
          matchedBy: ['KEYWORD'],
          why: 'Matched by keyword (smart search is unavailable right now)',
          title: { slug: 'title-2' },
        },
        {
          matchedBy: ['KEYWORD'],
          why: 'Matched by keyword (smart search is unavailable right now)',
          title: { slug: 'title-20' },
        },
      ]);
    });

    it('lists similar titles, using the series for an episode, and caches the ids', async () => {
      const query = '{ title(slug: "title-1") { similar(limit: 2) { slug } } }';
      const res = await gql(query).expect(200);
      expect(res.body.data.title.similar).toEqual([{ slug: 'title-2' }, { slug: 'title-3' }]);
      await gql(query).expect(200);
      expect(ai.calls.filter((c) => c.path.endsWith('/similar'))).toHaveLength(1);

      const episode = await gql('{ title(slug: "a-series-s1e1") { similar { slug } } }').expect(
        200,
      );
      expect(episode.body.data.title.similar).toEqual([{ slug: 'title-2' }, { slug: 'title-3' }]);
      expect(ai.calls.at(-1)?.path).toBe(`/titles/${SERIES_ID}/similar`);
    });

    it('returns no similar titles when the AI service fails', async () => {
      ai.handler = () => ({ status: 500, body: { statusCode: 500, code: 'INTERNAL' } });
      const res = await gql('{ title(slug: "title-4") { similar { slug } } }').expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.title.similar).toEqual([]);
    });

    it('rejects an empty search', async () => {
      const res = await gql('{ search(query: "   ") { totalCount } }');
      expect(res.body.errors[0].extensions.code).toBe('BAD_REQUEST');
    });

    it('shows a series with its seasons and episodes, and an episode with its series', async () => {
      const res = await gql(
        '{ title(slug: "a-series") { seasons episodes(season: 1) { slug series { slug } } } }',
      ).expect(200);
      expect(res.body.data.title).toEqual({
        seasons: [1],
        episodes: [{ slug: 'a-series-s1e1', series: { slug: 'a-series' } }],
      });
      expect(catalog.calls.find((c) => c.path.endsWith('/episodes'))?.query.get('season')).toBe(
        '1',
      );
    });

    it('lists, registers and removes devices', async () => {
      const list = await gql('{ myDevices { id type name } }').expect(200);
      expect(list.body.data.myDevices).toEqual([
        { id: 'web-00000001', type: 'WEB', name: 'Chrome on Mac' },
      ]);

      const registered = await gql(
        'mutation { registerDevice(input: { deviceId: "tv-00000001", type: SMART_TV, name: "Living room" }) { type name } }',
      ).expect(200);
      expect(registered.body.data.registerDevice).toEqual({
        type: 'SMART_TV',
        name: 'Living room',
      });
      const put = entitlement.calls.find((c) => c.method === 'PUT');
      expect(put?.path).toBe(`/users/${USER_ID}/devices/tv-00000001`);

      const removed = await gql('mutation { removeDevice(deviceId: "tv-00000001") }').expect(200);
      expect(removed.body.data.removeDevice).toBe(true);
    });

    it('runs a playback session: heartbeat, telemetry, stop with the final position', async () => {
      const progress = `{ titleId: "${titleId(1)}", positionSec: 300, durationSec: 6000 }`;
      const beat = await gql(
        `mutation { playbackHeartbeat(sessionId: "session-1", input: ${progress}) { heartbeatIntervalSec } }`,
      ).expect(200);
      expect(beat.body.data.playbackHeartbeat.heartbeatIntervalSec).toBe(30);

      const event = await gql(
        `mutation { reportPlaybackEvent(sessionId: "session-1", input: { type: BUFFERING, titleId: "${titleId(1)}", bufferingMs: 900 }) }`,
      ).expect(200);
      expect(event.body.data.reportPlaybackEvent).toBe(true);
      expect(playback.calls.find((c) => c.path.endsWith('/events'))?.body).toMatchObject({
        type: 'BUFFERING',
        bufferingMs: 900,
      });

      const stop = await gql(
        `mutation { stopPlayback(sessionId: "session-1", input: ${progress}) }`,
      ).expect(200);
      expect(stop.body.data.stopPlayback).toBe(true);
      const del = playback.calls.find((c) => c.method === 'DELETE');
      expect(del?.query.get('positionSec')).toBe('300');
    });

    it('rejects invalid playback input before calling the service', async () => {
      const res = await gql(
        'mutation { playbackHeartbeat(sessionId: "session-1", input: { titleId: "not-a-uuid", positionSec: -1 }) { expiresAt } }',
      );
      expect(res.body.errors[0].extensions.code).toBe('BAD_REQUEST');
      expect(playback.calls).toHaveLength(0);
    });

    it('builds continue watching, skipping titles the catalog no longer returns', async () => {
      const res = await gql(
        '{ continueWatching(first: 5) { positionSec progress title { slug } } }',
      ).expect(200);
      expect(res.body.data.continueWatching).toEqual([
        { positionSec: 1500, progress: 0.25, title: { slug: 'title-1' } },
        { positionSec: 120, progress: 0.02, title: { slug: 'title-3' } },
      ]);
    });
  });

  describe('ops (editors and admins)', () => {
    let editorToken: string;
    beforeAll(async () => {
      editorToken = await signToken(signingKey, {
        preferred_username: 'editor',
        groups: ['/viewer', '/editor'],
      });
    });
    const asEditor = (query: string, variables?: object) => gql(query, variables, editorToken);

    it('is closed to viewers', async () => {
      const res = await gql('{ aiUsage { totalCostUsd } }').expect(200);
      expect(res.body.errors[0].extensions.code).toBe('FORBIDDEN');
      expect(ai.calls).toHaveLength(0);
    });

    it('reports playback analytics from the catalog', async () => {
      const res = await asEditor(`{
        topPlaybackErrors(days: 7, first: 3) { totalErrors items { code count previousCount titles { name count } } }
        titleAnalytics(titleId: "${titleId(1)}", days: 500) { name totals { errorRate } daily { date starts } }
      }`).expect(200);
      expect(res.body.errors).toBeUndefined();
      expect(res.body.data.topPlaybackErrors.items[0]).toEqual({
        code: 'MANIFEST_TIMEOUT',
        count: 30,
        previousCount: 5,
        titles: [{ name: 'Title 1', count: 20 }],
      });
      expect(res.body.data.titleAnalytics.totals.errorRate).toBe(0.02);
      const analyticsCall = catalog.calls.find((c) => c.path.startsWith('/analytics/titles/'));
      expect(analyticsCall?.query.get('days')).toBe('90'); // clamped
    });

    it('reports AI usage, cache savings and guardrail events', async () => {
      const res = await asEditor(
        '{ aiUsage(days: 1) { cacheHitRate totalSavedUsd rows { agent cacheHits } guardrails { rule events } } }',
      ).expect(200);
      expect(res.body.data.aiUsage).toEqual({
        cacheHitRate: 0.25,
        totalSavedUsd: 0.002,
        rows: [{ agent: 'copilot_analytics', cacheHits: 1 }],
        guardrails: [{ rule: 'ignore_instructions', events: 2 }],
      });
    });

    it('asks the copilot and maps citations and tool calls', async () => {
      const res = await asEditor(
        `mutation($input: AskCopilotInput!) { askCopilot(input: $input) {
          threadId agent answer blocked citations { kind id } toolCalls { tool argsJson } pendingActions { tool }
        } }`,
        { input: { message: 'Top errors?' } },
      ).expect(200);
      expect(res.body.data.askCopilot).toMatchObject({
        threadId: THREAD_ID,
        agent: 'analytics',
        citations: [
          { kind: 'TITLE', id: titleId(1) },
          { kind: 'GUIDELINE', id: 'maturity-ratings#2' },
        ],
        toolCalls: [{ tool: 'get_top_errors', argsJson: '{"days":3}' }],
      });
      expect(ai.calls[0]?.body).toEqual({ message: 'Top errors?', stream: false });
      const principal = await createInternalTokenVerifier(SECRET)(
        String(ai.calls[0]?.headers[INTERNAL_TOKEN_HEADER]),
      );
      expect(principal.roles).toContain('editor');
    });

    it('confirms actions and lists conversations', async () => {
      const confirmed = await asEditor(
        `mutation { confirmCopilotAction(threadId: "${THREAD_ID}", approved: true) { answer } }`,
      ).expect(200);
      expect(confirmed.body.data.confirmCopilotAction.answer).toContain('MANIFEST_TIMEOUT');
      expect(ai.calls[0]?.body).toEqual({ approved: true, stream: false });

      const threads = await asEditor(`{
        copilotThreads { id title }
        copilotThread(id: "${THREAD_ID}") { messages { role content } pendingActions { tool argsJson } }
      }`).expect(200);
      expect(threads.body.data.copilotThreads).toEqual([{ id: THREAD_ID, title: 'Top errors' }]);
      expect(threads.body.data.copilotThread.pendingActions).toEqual([
        { tool: 'update_title_tags', argsJson: '{"add":["heist"]}' },
      ]);
    });

    it('starts an upload, lists the pipeline and the review queue', async () => {
      const res = await asEditor(
        `mutation($input: StartUploadInput!) {
          startUpload(input: $input) { titleId uploadUrl method headers { name value } }
        }`,
        {
          input: {
            type: 'MOVIE',
            name: 'New Film',
            description: 'A brief that is long enough to send.',
            fileName: 'cut.mp4',
            contentType: 'video/mp4',
            sizeBytes: 1024,
          },
        },
      ).expect(200);
      expect(res.body.data.startUpload).toEqual({
        titleId: titleId(90),
        uploadUrl: 'http://s3.test/put',
        method: 'PUT',
        headers: [
          { name: 'content-type', value: 'video/mp4' },
          { name: 'x-amz-meta-uploaded-by', value: USER_ID },
        ],
      });
      expect(workflow.calls[0]?.body).toMatchObject({ name: 'New Film', sizeBytes: 1024 });
      expect(workflow.calls[0]?.headers['x-internal-token']).toBeDefined();

      const lists = await asEditor(`{
        pipelineTitles { id status updatedAt }
        reviewQueue { taskKey titleName revision moderationResult flagCount highestSeverity }
      }`).expect(200);
      expect(lists.body.data.pipelineTitles).toEqual([
        { id: titleId(91), status: 'DRAFT', updatedAt: '2026-12-13T11:00:00Z' },
        { id: titleId(90), status: 'IN_REVIEW', updatedAt: '2026-12-13T10:00:00Z' },
      ]);
      expect(lists.body.data.reviewQueue).toEqual([
        {
          taskKey: '2251799813685400',
          titleName: 'New Film',
          revision: 0,
          moderationResult: 'NEEDS_ATTENTION',
          flagCount: 1,
          highestSeverity: null,
        },
      ]);
    });

    it('shows a review and passes the decision through', async () => {
      const res = await asEditor(`{
        review(taskKey: "2251799813685400") {
          revision maxRevisions confidence previousNotes
          current { status maturityRating releaseYear }
          proposal { genres }
          flags { code severity }
        }
      }`).expect(200);
      expect(res.body.data.review).toEqual({
        revision: 0,
        maxRevisions: 2,
        confidence: 0.9,
        previousNotes: null,
        current: { status: 'IN_REVIEW', maturityRating: 'UA13', releaseYear: null },
        proposal: { genres: ['Thriller'] },
        flags: [{ code: 'VIOLENCE', severity: 'MEDIUM' }],
      });

      const decided = await asEditor(
        `mutation($input: DecideReviewInput!) { decideReview(input: $input) { taskKey decision } }`,
        {
          input: {
            taskKey: '2251799813685400',
            decision: 'APPROVE',
            metadata: { genres: ['Crime'] },
          },
        },
      ).expect(200);
      expect(decided.body.data.decideReview).toEqual({
        taskKey: '2251799813685400',
        decision: 'APPROVE',
      });
      const call = workflow.calls.find((c) => c.path.endsWith('/decision'));
      expect(call?.body).toEqual({ decision: 'APPROVE', metadata: { genres: ['Crime'] } });

      const missing = await asEditor('{ review(taskKey: "1") { taskKey } }').expect(200);
      expect(missing.body.errors[0].extensions.code).toBe('REVIEW_NOT_FOUND');
    });

    it('enriches and moderates titles', async () => {
      const res = await asEditor(`mutation {
        enrichTitle(titleId: "${titleId(1)}") { tags maturityRating checksJson citations }
        moderateTitle(titleId: "${titleId(1)}") { verdict modelChecked issues { rule severity } }
      }`).expect(200);
      expect(res.body.data.enrichTitle).toEqual({
        tags: ['heist', 'city'],
        maturityRating: 'UA13',
        checksJson: '{"attempts":1}',
        citations: ['metadata-style#1'],
      });
      expect(res.body.data.moderateTitle).toEqual({
        verdict: 'REVIEW',
        modelChecked: false,
        issues: [{ rule: 'rating_check_2', severity: 'REVIEW' }],
      });
    });

    describe('streaming (REST + SSE)', () => {
      const post = (path: string, body: object, bearer = editorToken) =>
        request(app.getHttpServer()).post(path).set('authorization', `Bearer ${bearer}`).send(body);

      it('streams the AI service events through unchanged', async () => {
        const res = await post('/copilot/stream', { message: 'Top errors?' }).expect(200);
        expect(res.headers['content-type']).toContain('text/event-stream');
        expect(res.text).toBe(SSE_BODY);
        expect(ai.calls[0]?.body).toEqual({ message: 'Top errors?', stream: true });
      });

      it('streams the rest of a run after a confirmation', async () => {
        const res = await post(`/copilot/threads/${THREAD_ID}/confirm`, { approved: false }).expect(
          200,
        );
        expect(res.text).toBe(SSE_BODY);
        expect(ai.calls[0]?.body).toEqual({ approved: false, stream: true });
      });

      it('checks role and input before calling the AI service', async () => {
        await post('/copilot/stream', { message: 'hi' }, token).expect(403);
        await post('/copilot/stream', { message: '' }).expect(400);
        await post('/copilot/threads/not-a-uuid/confirm', { approved: true }).expect(400);
        expect(ai.calls).toHaveLength(0);
      });

      it('passes an error from the AI service through as JSON', async () => {
        const res = await post('/copilot/stream', { message: 'busy' }).expect(409);
        expect(res.body.code).toBe('CONFIRMATION_PENDING');
      });
    });
  });

  describe('errors', () => {
    const START =
      'mutation($id: ID!) { startPlayback(titleId: $id, deviceId: "web-00000001") { sessionId manifestUrl } }';

    it('starts playback', async () => {
      const res = await gql(START, { id: titleId(1) }).expect(200);
      expect(res.body.data.startPlayback).toEqual({
        sessionId: 'session-1',
        manifestUrl: 'https://streams.test/main.m3u8',
      });
    });

    it('passes a domain error code and its details through to the client', async () => {
      const details = { plan: 'BASIC', maxStreams: 2, activeStreams: [] };
      playback.handler = () => ({
        status: 409,
        body: {
          statusCode: 409,
          code: 'CONCURRENCY_LIMIT_REACHED',
          message: 'Your BASIC plan allows 2 stream(s) at a time',
          details,
        },
      });
      try {
        const res = await gql(START, { id: titleId(1) }).expect(200);
        expect(res.body.errors[0].message).toBe('Your BASIC plan allows 2 stream(s) at a time');
        expect(res.body.errors[0].extensions).toEqual({
          code: 'CONCURRENCY_LIMIT_REACHED',
          statusCode: 409,
          details,
        });
      } finally {
        playback.handler = playbackHandler;
      }
    });

    it('hides the internals of a failing service behind BAD_GATEWAY', async () => {
      playback.handler = () => ({ status: 500, body: { message: 'secret stack trace' } });
      try {
        const res = await gql(START, { id: titleId(1) }).expect(200);
        expect(res.body.errors[0].extensions.code).toBe('BAD_GATEWAY');
        expect(JSON.stringify(res.body)).not.toContain('secret stack trace');
        // Starting a session is not idempotent, so it is never retried.
        expect(playback.calls).toHaveLength(1);
      } finally {
        playback.handler = playbackHandler;
      }
    });
  });

  describe('query limits', () => {
    it('rejects queries nested deeper than the limit, following fragments', async () => {
      const res = await gql(`
        query { home(device: WEB) { items { edges { node { ...Deep } } } } }
        fragment Deep on Title { series { series { series { id } } } }
      `).expect(400);
      expect(res.body.errors[0].extensions.code).toBe('QUERY_TOO_DEEP');
      expect(catalog.calls).toHaveLength(0);
    });

    it('rejects queries that would cost too much before resolving anything', async () => {
      // ~10 rails x 20 items x 20 episodes each: far over the test limit of 3000.
      const res = await gql(
        '{ home(device: WEB) { items(first: 20) { edges { node { episodes { id name slug genres } } } } } }',
      );
      expect(res.body.errors[0].extensions.code).toBe('QUERY_TOO_COMPLEX');
      expect(catalog.calls).toHaveLength(0);
    });
  });
});
