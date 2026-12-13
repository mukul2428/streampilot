import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { randomUUID } from 'node:crypto';
import { signInternalToken, type Principal } from '@streampilot/auth';
import { InMemoryEventPublisher } from '@streampilot/messaging';
import { configureApp } from '@streampilot/nest-kit';
import { buildCatalog, buildPlaybackAnalytics } from '@streampilot/seed-data';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { type CatalogEnv } from '../src/env';
import { PrismaService } from '../src/prisma.service';
import { TelemetryAggregator, type TelemetryEvent, utcDay } from '../src/telemetry/aggregator';
import { TelemetryConsumer } from '../src/telemetry/consumer';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const ROOT = join(__dirname, '..');
const catalog = buildCatalog();

const viewer: Principal = { userId: 'u-viewer', username: 'viewer', roles: ['viewer'] };
const editor: Principal = { userId: 'u-editor', username: 'editor', roles: ['viewer', 'editor'] };

describe('catalog service (Postgres via Testcontainers)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let viewerToken: string;
  let editorToken: string;
  const publisher = new InMemoryEventPublisher();

  const api = () => request(app.getHttpServer());
  const asViewer = (path: string) => api().get(path).set('x-internal-token', viewerToken);
  const asEditor = (path: string) => api().get(path).set('x-internal-token', editorToken);

  beforeAll(async () => {
    // Same image as docker-compose, so CI and local runs need no extra pull.
    container = await new PostgreSqlContainer('pgvector/pgvector:pg16')
      .withDatabase('catalog')
      .withUsername('catalog_svc')
      .withPassword('catalog_svc')
      .start();
    const databaseUrl = `${container.getConnectionUri()}?schema=catalog`;
    const env = { ...process.env, DATABASE_URL: databaseUrl };

    // The real migrations and seed, exactly as `pnpm dev:up` runs them.
    execFileSync(join(ROOT, 'node_modules/.bin/prisma'), ['migrate', 'deploy'], {
      cwd: ROOT,
      env,
      stdio: 'pipe',
    });
    execFileSync(join(ROOT, 'node_modules/.bin/tsx'), ['prisma/seed.ts'], {
      cwd: ROOT,
      env,
      stdio: 'pipe',
    });

    const config: CatalogEnv = {
      NODE_ENV: 'test',
      SERVICE_NAME: 'catalog',
      PORT: 0,
      LOG_LEVEL: 'silent',
      DATABASE_URL: databaseUrl,
      DB_POOL_MAX: 5,
      INTERNAL_TOKEN_SECRET: SECRET,
      AWS_REGION: 'us-east-1',
      EVENT_BUS_NAME: 'test',
      // No KAFKA_BROKERS: the consumer loop stays off; tests call it directly.
      KAFKA_TELEMETRY_TOPIC: 'playback.events',
      KAFKA_CONSUMER_GROUP: 'test',
      PLAYBACK_ALERT_ERROR_RATE: 0.5,
      PLAYBACK_ALERT_MIN_STARTS: 3,
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forEnv(config, { publisher })],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, { title: 'catalog', description: 'test', docs: false });
    await app.init();

    viewerToken = await signInternalToken(viewer, { secret: SECRET });
    editorToken = await signInternalToken(editor, { secret: SECRET });
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  describe('auth', () => {
    it('keeps health public and everything else behind the internal token', async () => {
      await api().get('/health/ready').expect(200);
      await api().get('/titles').expect(401);
      await api().get('/titles').set('x-internal-token', 'forged').expect(401);
    });
  });

  describe('listing', () => {
    it('pages with an opaque cursor, without overlap', async () => {
      const first = await asViewer('/titles?type=MOVIE&limit=5').expect(200);
      expect(first.body.items).toHaveLength(5);
      expect(first.body.nextCursor).toEqual(expect.any(String));

      const second = await asViewer(
        `/titles?type=MOVIE&limit=5&cursor=${first.body.nextCursor}`,
      ).expect(200);
      const firstIds = first.body.items.map((title: { id: string }) => title.id);
      const secondIds = second.body.items.map((title: { id: string }) => title.id);
      expect(secondIds.some((id: string) => firstIds.includes(id))).toBe(false);
    });

    it('rejects a tampered cursor', async () => {
      const response = await asViewer('/titles?cursor=bm90LWEtdXVpZA').expect(400);
      expect(response.body.code).toBe('INVALID_CURSOR');
    });

    it('never shows unpublished titles to viewers', async () => {
      const draft = catalog.titles.find((title) => title.status !== 'PUBLISHED');
      const response = await asViewer(`/titles?ids=${draft?.id ?? ''}`).expect(200);
      expect(response.body.items).toEqual([]);
      await asViewer(`/titles/by-slug/${draft?.slug ?? ''}`).expect(404);
      await asViewer('/titles?status=IN_REVIEW').expect(403);

      const asEditorResponse = await asEditor('/titles?status=IN_REVIEW').expect(200);
      expect(asEditorResponse.body.items.length).toBeGreaterThan(0);
      await asEditor(`/titles/by-slug/${draft?.slug ?? ''}`).expect(200);
    });

    it('batch-fetches by ids (the BFF DataLoader path)', async () => {
      const ids = catalog.collections[0]?.titleIds.slice(0, 5) ?? [];
      const response = await asViewer(`/titles?ids=${ids.join(',')}`).expect(200);
      expect(response.body.items.map((title: { id: string }) => title.id).sort()).toEqual(
        [...ids].sort(),
      );
    });

    it('validates query parameters', async () => {
      const response = await asViewer('/titles?ids=not-a-uuid&limit=500').expect(400);
      expect(response.body.details).toEqual(
        expect.arrayContaining(['limit must not be greater than 100']),
      );
    });
  });

  describe('series', () => {
    const series = catalog.titles.find((title) => title.type === 'SERIES');
    const episodes = catalog.titles.filter((title) => title.parentId === series?.id);

    it('lists seasons and episodes in order', async () => {
      const seasons = await asViewer(`/titles/${series?.id ?? ''}/seasons`).expect(200);
      expect(seasons.body).toEqual([...new Set(episodes.map((episode) => episode.seasonNumber))]);

      const seasonOne = await asViewer(`/titles/${series?.id ?? ''}/episodes?season=1`).expect(200);
      expect(
        seasonOne.body.map((episode: { episodeNumber: number }) => episode.episodeNumber),
      ).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('refuses episodes of a movie', async () => {
      const movie = catalog.titles.find(
        (title) => title.type === 'MOVIE' && title.status === 'PUBLISHED',
      );
      const response = await asViewer(`/titles/${movie?.id ?? ''}/episodes`).expect(400);
      expect(response.body.code).toBe('NOT_A_SERIES');
    });
  });

  describe('search', () => {
    it('finds titles by fuzzy name and by genre, published only', async () => {
      const target = catalog.titles.find(
        (title) => title.type === 'MOVIE' && title.status === 'PUBLISHED',
      );
      const byName = await asViewer(
        `/titles/search?q=${encodeURIComponent(target?.name ?? '')}`,
      ).expect(200);
      expect(byName.body.items[0]?.id).toBe(target?.id);

      const byGenre = await asViewer('/titles/search?q=comedy&limit=50').expect(200);
      expect(byGenre.body.total).toBeGreaterThan(0);
      for (const title of byGenre.body.items) {
        expect(title.status).toBe('PUBLISHED');
        expect(title.type).not.toBe('EPISODE');
      }
    });

    it('treats LIKE wildcards literally', async () => {
      await asViewer('/titles/search?q=%25%25%25').expect(200, { items: [], total: 0 });
    });
  });

  describe('collections', () => {
    it('returns only the rails targeted at the device, in order', async () => {
      const mobile = await asViewer('/collections?device=MOBILE').expect(200);
      const tv = await asViewer('/collections?device=SMART_TV').expect(200);
      const slugs = (body: { slug: string }[]) => body.map((collection) => collection.slug);
      expect(slugs(mobile.body)).toContain('quick-watches');
      expect(slugs(mobile.body)).not.toContain('big-screen-epics');
      expect(slugs(tv.body)).toContain('big-screen-epics');
      expect(mobile.body.map((c: { sortOrder: number }) => c.sortOrder)).toEqual(
        [...mobile.body.map((c: { sortOrder: number }) => c.sortOrder)].sort((a, b) => a - b),
      );
    });
  });

  describe('editing', () => {
    const movie = {
      type: 'MOVIE',
      name: 'Integration Test Movie',
      synopsis: 'A synopsis.',
      shortSynopsis: 'Short.',
      maturityRating: 'UA13',
      genres: ['Drama'],
      cast: [{ name: 'Test Actor', role: 'Lead' }],
    };

    it('lets editors create a DRAFT title, and not viewers', async () => {
      await api().post('/titles').set('x-internal-token', viewerToken).send(movie).expect(403);
      const created = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send(movie)
        .expect(201);
      expect(created.body).toMatchObject({
        slug: 'integration-test-movie',
        status: 'DRAFT',
        cast: movie.cast,
      });

      const again = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send(movie)
        .expect(201);
      expect(again.body.slug).toBe('integration-test-movie-2');

      const duplicate = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send({ ...movie, slug: 'integration-test-movie' })
        .expect(409);
      expect(duplicate.body.code).toBe('TITLE_CONFLICT');
    });

    it('validates episodes and unknown fields', async () => {
      const response = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send({ ...movie, type: 'EPISODE', status: 'PUBLISHED' })
        .expect(400);
      expect(response.body.details).toEqual(
        expect.arrayContaining(['property status should not exist', 'parentId must be a UUID']),
      );

      const movieId = catalog.titles.find((title) => title.type === 'MOVIE')?.id ?? '';
      const notSeries = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send({ ...movie, type: 'EPISODE', parentId: movieId, seasonNumber: 1, episodeNumber: 1 })
        .expect(422);
      expect(notSeries.body.code).toBe('INVALID_PARENT');
    });

    it('updates a title and enforces status transitions', async () => {
      const created = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send({ ...movie, name: 'Lifecycle Movie' })
        .expect(201);
      const id: string = created.body.id;

      const updated = await api()
        .patch(`/titles/${id}`)
        .set('x-internal-token', editorToken)
        .send({ synopsis: 'Better synopsis.' })
        .expect(200);
      expect(updated.body.synopsis).toBe('Better synopsis.');

      const status = (to: string) =>
        api()
          .post(`/titles/${id}/status`)
          .set('x-internal-token', editorToken)
          .send({ status: to });

      const skipped = await status('PUBLISHED').expect(409);
      expect(skipped.body).toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
        details: { from: 'DRAFT' },
      });

      await status('IN_REVIEW').expect(201);
      const published = await status('PUBLISHED').expect(201);
      expect(published.body.status).toBe('PUBLISHED');
      expect(published.body.publishedAt).toEqual(expect.any(String));

      // Now visible to viewers.
      await asViewer(`/titles/${id}`).expect(200);

      // Announced for cache invalidation, re-embedding and notifications...
      expect(publisher.ofType('TitlePublished').at(-1)?.data).toMatchObject({
        titleId: id,
        slug: 'lifecycle-movie',
        publishedBy: editor.userId,
      });
      // ...and first on the "New releases" rail.
      const rails = await asViewer('/collections?device=WEB').expect(200);
      const newReleases = (rails.body as { slug: string; titleIds: string[] }[]).find(
        (rail) => rail.slug === 'new-releases',
      );
      expect(newReleases?.titleIds[0]).toBe(id);
    });

    it('lets a reviewer send a title back to enrichment', async () => {
      const created = await api()
        .post('/titles')
        .set('x-internal-token', editorToken)
        .send({ ...movie, name: 'Loop Movie' })
        .expect(201);
      const status = (to: string) =>
        api()
          .post(`/titles/${created.body.id as string}/status`)
          .set('x-internal-token', editorToken)
          .send({ status: to });
      await status('ENRICHING').expect(201);
      await status('IN_REVIEW').expect(201);
      await status('ENRICHING').expect(201);
      await status('REJECTED').expect(201);
    });

    it('returns 404 when updating a missing title', async () => {
      const response = await api()
        .patch('/titles/00000000-0000-4000-8000-000000000000')
        .set('x-internal-token', editorToken)
        .send({ name: 'x' })
        .expect(404);
      expect(response.body.code).toBe('TITLE_NOT_FOUND');
    });
  });
  describe('analytics', () => {
    const problemIds = buildPlaybackAnalytics(catalog.titles, {
      endDate: new Date(),
    }).problemTitleIds;

    it('is for editors and admins only', async () => {
      await asViewer('/analytics/top-errors').expect(403);
      await asViewer(`/analytics/titles/${problemIds[0] ?? ''}`).expect(403);
    });

    it('ranks error codes and names the most affected titles', async () => {
      const response = await asEditor('/analytics/top-errors?days=3&limit=3').expect(200);
      const body = response.body as {
        days: number;
        totalStarts: number;
        totalErrors: number;
        items: {
          code: string;
          count: number;
          previousCount: number;
          titles: { titleId: string; name: string }[];
        }[];
      };
      expect(body.days).toBe(3);
      expect(body.items).toHaveLength(3);
      expect(body.totalStarts).toBeGreaterThan(body.totalErrors);
      const counts = body.items.map((item) => item.count);
      expect([...counts].sort((a, b) => b - a)).toEqual(counts);
      // The seeded spike: MANIFEST_TIMEOUT leads, driven by the problem titles.
      const [first] = body.items;
      expect(first?.code).toBe('MANIFEST_TIMEOUT');
      expect(first?.count).toBeGreaterThan(first?.previousCount ?? 0);
      expect(first?.titles.map((t) => t.titleId).sort()).toEqual([...problemIds].sort());
      expect(first?.titles[0]?.name).toEqual(expect.any(String));
    });

    it('reports daily stats and totals for a title', async () => {
      const id = problemIds[0] ?? '';
      const response = await asEditor(`/analytics/titles/${id}?days=7`).expect(200);
      expect(response.body.daily).toHaveLength(7);
      expect(response.body.totals.starts).toBe(
        response.body.daily.reduce((sum: number, day: { starts: number }) => sum + day.starts, 0),
      );
      expect(response.body.totals.errorRate).toBeGreaterThan(0);
      expect(response.body.errorsByCode[0].code).toBe('MANIFEST_TIMEOUT');
    });

    it('validates the window and the title', async () => {
      await asEditor('/analytics/top-errors?days=0').expect(400);
      await asEditor('/analytics/top-errors?days=91').expect(400);
      const missing = await asEditor(
        '/analytics/titles/00000000-0000-4000-8000-000000000000',
      ).expect(404);
      expect(missing.body.code).toBe('TITLE_NOT_FOUND');
    });
  });

  describe('telemetry', () => {
    const event = (titleId: string, extra: Partial<TelemetryEvent>): TelemetryEvent => ({
      eventId: randomUUID(),
      type: 'START',
      sessionId: 's-1',
      userId: viewer.userId,
      titleId,
      occurredAt: '2026-12-13T10:00:00.000Z',
      ...extra,
    });
    const statsOf = (titleId: string, isoTime = '2026-12-13T10:00:00.000Z') =>
      app.get(PrismaService).playbackDailyStats.findUnique({
        where: { titleId_date: { titleId, date: utcDay(isoTime) } },
      });

    it('counts starts, completes, errors and averages, once per event', async () => {
      const aggregator = app.get(TelemetryAggregator);
      const titleId = randomUUID();
      const first = event(titleId, { startupMs: 1000 });

      expect(await aggregator.apply(first)).toBe(true);
      await aggregator.apply(event(titleId, { startupMs: 3000 }));
      await aggregator.apply(event(titleId, { type: 'COMPLETE' }));
      await aggregator.apply(event(titleId, { type: 'ERROR', errorCode: 'DRM_LICENSE_FAILED' }));
      await aggregator.apply(event(titleId, { type: 'HEARTBEAT', bitrateKbps: 3000 }));
      await aggregator.apply(event(titleId, { type: 'BITRATE_CHANGE', bitrateKbps: 5000 }));
      await aggregator.apply(event(titleId, { type: 'BUFFERING', bufferingMs: 900 }));
      // Redelivered by Kafka: skipped.
      expect(await aggregator.apply(first)).toBe(false);

      expect(await statsOf(titleId)).toMatchObject({
        starts: 2,
        completes: 1,
        errors: 1,
        avgStartupMs: 2000,
        avgBitrateKbps: 4000,
        bitrateSamples: 2,
      });
      const codes = await app.get(PrismaService).playbackErrorDailyStats.findMany({
        where: { titleId },
      });
      expect(codes).toMatchObject([{ errorCode: 'DRM_LICENSE_FAILED', count: 1 }]);
    });

    it('counts each event on its own UTC day', async () => {
      const aggregator = app.get(TelemetryAggregator);
      const titleId = randomUUID();
      await aggregator.apply(event(titleId, { occurredAt: '2026-12-12T23:59:59.000Z' }));
      await aggregator.apply(event(titleId, { occurredAt: '2026-12-13T00:00:01.000Z' }));
      expect((await statsOf(titleId, '2026-12-12T23:59:59.000Z'))?.starts).toBe(1);
      expect((await statsOf(titleId))?.starts).toBe(1);
    });

    it('raises one PlaybackError.v1 alert when the error rate spikes', async () => {
      const aggregator = app.get(TelemetryAggregator);
      const titleId = randomUUID();
      const alerts = () =>
        publisher.ofType('PlaybackError').filter((e) => e.data.titleId === titleId);
      for (let i = 0; i < 4; i += 1) await aggregator.apply(event(titleId, {}));

      await aggregator.apply(event(titleId, { type: 'ERROR', errorCode: 'MANIFEST_TIMEOUT' }));
      expect(alerts()).toHaveLength(0); // 1 / 4 is below the 0.5 threshold
      await aggregator.apply(event(titleId, { type: 'ERROR', errorCode: 'MANIFEST_TIMEOUT' }));
      await aggregator.apply(event(titleId, { type: 'ERROR', errorCode: 'DRM_LICENSE_FAILED' }));

      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]?.data).toMatchObject({
        starts: 4,
        errors: 2,
        errorRate: 0.5,
        threshold: 0.5,
        topErrorCodes: [{ code: 'MANIFEST_TIMEOUT', count: 2 }],
      });
    });

    it('classifies raw Kafka records', async () => {
      const consumer = app.get(TelemetryConsumer);
      const record = JSON.stringify(event(randomUUID(), {}));
      expect(await consumer.processRecord('not json')).toBe('invalid');
      expect(await consumer.processRecord(JSON.stringify({ type: 'START' }))).toBe('invalid');
      expect(await consumer.processRecord(undefined)).toBe('invalid');
      expect(await consumer.processRecord(record)).toBe('counted');
      expect(await consumer.processRecord(record)).toBe('duplicate');
    });

    it('prunes processed ids once Kafka can no longer redeliver them', async () => {
      const aggregator = app.get(TelemetryAggregator);
      await aggregator.apply(event(randomUUID(), {}));
      expect(await aggregator.pruneProcessed()).toBe(0);
      const later = new Date(Date.now() + 9 * 86_400_000);
      expect(await aggregator.pruneProcessed(later)).toBeGreaterThan(0);
    });
  });
});
