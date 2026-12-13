import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CreateBucketCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { signInternalToken, type Principal } from '@streampilot/auth';
import { createEvent, EVENT_SOURCES, type EventDataMap } from '@streampilot/contracts';
import { InMemoryEventPublisher } from '@streampilot/messaging';
import { configureApp } from '@streampilot/nest-kit';
import { LocalstackContainer, type StartedLocalStackContainer } from '@testcontainers/localstack';
import request from 'supertest';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { AppModule } from '../src/app.module';
import type { CatalogPort, CatalogTitle, CreateDraft, TitlePatch } from '../src/catalog.client';
import type { WorkflowEnv } from '../src/env';
import { WorkflowEventHandler } from '../src/events';

const SECRET = 'test-secret-that-is-at-least-32-characters';
const BUCKET = 'streampilot-uploads';
const editor: Principal = { userId: 'editor-1', username: 'editor', roles: ['editor'] };
const viewer: Principal = { userId: 'viewer-1', username: 'viewer', roles: ['viewer'] };

/** The catalog, in memory: titles plus a log of who changed what. */
class FakeCatalog implements CatalogPort {
  readonly titles = new Map<string, CatalogTitle>();
  readonly writes: { action: string; titleId: string; by: string; value: unknown }[] = [];

  createDraft(input: CreateDraft, as: Principal): Promise<CatalogTitle> {
    const id = randomUUID();
    const title: CatalogTitle = {
      id,
      slug: input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      type: input.type,
      name: input.name,
      synopsis: input.synopsis,
      shortSynopsis: input.shortSynopsis,
      releaseYear: input.releaseYear ?? null,
      maturityRating: input.maturityRating,
      languages: input.languages ?? [],
      genres: [],
      moods: [],
      tags: [],
      status: 'DRAFT',
      mediaKey: input.mediaKey ?? null,
      updatedAt: new Date().toISOString(),
    };
    this.titles.set(id, title);
    this.writes.push({ action: 'create', titleId: id, by: as.userId, value: input });
    return Promise.resolve({ ...title });
  }

  getTitle(id: string): Promise<CatalogTitle> {
    const title = this.titles.get(id);
    return title ? Promise.resolve({ ...title }) : Promise.reject(new Error(`no title ${id}`));
  }

  updateTitle(id: string, patch: TitlePatch, as: Principal): Promise<CatalogTitle> {
    const title = { ...this.titles.get(id), ...patch } as CatalogTitle;
    this.titles.set(id, title);
    this.writes.push({ action: 'update', titleId: id, by: as.userId, value: patch });
    return Promise.resolve({ ...title });
  }

  setStatus(id: string, status: string, as: Principal): Promise<CatalogTitle> {
    const title = { ...this.titles.get(id), status } as CatalogTitle;
    this.titles.set(id, title);
    this.writes.push({ action: 'status', titleId: id, by: as.userId, value: status });
    return Promise.resolve({ ...title });
  }
}

/** Poll until `probe` returns a value (search results in Camunda lag by up to a second). */
async function eventually<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  what: string,
): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const proposal = {
  synopsis: 'A retired safecracker is pulled into one last job across a flooded Mumbai.',
  shortSynopsis: 'One last job in a flooded city.',
  genres: ['thriller', 'crime'],
  moods: ['tense'],
  tags: ['heist', 'monsoon'],
  maturityRating: 'UA13' as const,
};

describe('workflow service (Camunda + LocalStack)', () => {
  let camunda: StartedTestContainer;
  let localstack: StartedLocalStackContainer;
  let app: INestApplication;
  let events: WorkflowEventHandler;
  const catalog = new FakeCatalog();
  const publisher = new InMemoryEventPublisher();
  const notifications: unknown[] = [];
  let editorToken: string;

  const api = () => request(app.getHttpServer());

  /** What the AI service would do: answer the latest request for the title. */
  async function answerEnrichment(
    titleId: string,
    nth: number,
    override = {},
  ): Promise<EventDataMap['TitleEnrichmentRequested.v1']> {
    const requested = await eventually(
      () =>
        publisher.ofType('TitleEnrichmentRequested').filter((e) => e.data.titleId === titleId)[
          nth - 1
        ],
      `enrichment request #${nth}`,
    );
    await events.handle(
      createEvent(
        'TitleEnriched.v1',
        {
          jobId: requested.data.jobId,
          titleId,
          processInstanceKey: requested.data.processInstanceKey,
          proposal: { ...proposal, ...override },
          model: 'test-model',
          promptVersion: 'enrich@1',
          confidence: 0.8,
        },
        { source: EVENT_SOURCES.ai },
      ),
    );
    return requested.data;
  }

  async function answerModeration(
    titleId: string,
    nth: number,
    result: 'OK' | 'NEEDS_ATTENTION' | 'BLOCKED',
  ): Promise<void> {
    const requested = await eventually(
      () =>
        publisher.ofType('TitleModerationRequested').filter((e) => e.data.titleId === titleId)[
          nth - 1
        ],
      `moderation request #${nth}`,
    );
    const flags =
      result === 'OK'
        ? []
        : [
            {
              code: 'VIOLENCE',
              severity: result === 'BLOCKED' ? 'HIGH' : 'MEDIUM',
              message: 'Graphic violence',
              field: 'synopsis',
            } as const,
          ];
    await events.handle(
      createEvent(
        'TitleModerated.v1',
        {
          jobId: requested.data.jobId,
          titleId,
          processInstanceKey: requested.data.processInstanceKey,
          result,
          flags,
          model: 'test-model',
          promptVersion: 'moderate@1',
        },
        { source: EVENT_SOURCES.ai },
      ),
    );
  }

  async function upload(name: string): Promise<string> {
    const ticket = await api()
      .post('/uploads')
      .set('x-internal-token', editorToken)
      .send({
        type: 'MOVIE',
        name,
        description: 'An editor brief that is long enough.',
        fileName: 'cut 1.mp4',
        contentType: 'video/mp4',
        sizeBytes: 5,
      })
      .expect(201);
    const { titleId, objectKey } = ticket.body as { titleId: string; objectKey: string };
    await events.handle(
      createEvent(
        'TitleUploaded.v1',
        {
          titleId,
          bucket: BUCKET,
          objectKey,
          contentType: 'video/mp4',
          sizeBytes: 5,
          uploadedBy: editor.userId,
        },
        { source: EVENT_SOURCES.onUpload },
      ),
    );
    return titleId;
  }

  async function openReview(titleId: string, revision: number): Promise<string> {
    return eventually(async () => {
      const res = await api().get('/reviews').set('x-internal-token', editorToken).expect(200);
      const item = (res.body as { taskKey: string; titleId: string; revision: number }[]).find(
        (r) => r.titleId === titleId && r.revision === revision,
      );
      return item?.taskKey;
    }, `review of ${titleId} (revision ${revision})`);
  }

  beforeAll(async () => {
    Logger.overrideLogger(['error']);
    [camunda, localstack] = await Promise.all([
      new GenericContainer('camunda/camunda:8.10.13')
        .withCopyFilesToContainer([
          {
            source: join(__dirname, '..', '..', '..', 'docker', 'camunda', 'application.yaml'),
            target: '/usr/local/camunda/config/application.yaml',
          },
        ])
        .withExposedPorts(8080, 9600)
        .withWaitStrategy(Wait.forHttp('/actuator/health/readiness', 9600).forStatusCode(200))
        .withStartupTimeout(180_000)
        .start(),
      new LocalstackContainer('localstack/localstack:4.14').start(),
    ]);
    // Camunda reports ready a moment before its demo user exists: wait for an authorized call.
    const camundaUrl = `http://${camunda.getHost()}:${camunda.getMappedPort(8080)}`;
    const basic = `Basic ${Buffer.from('demo:demo').toString('base64')}`;
    await eventually(
      async () =>
        (await fetch(`${camundaUrl}/v2/topology`, { headers: { authorization: basic } })).ok
          ? true
          : undefined,
      'Camunda authentication',
    );
    const endpoint = localstack.getConnectionUri();
    process.env.AWS_ACCESS_KEY_ID = 'test';
    process.env.AWS_SECRET_ACCESS_KEY = 'test';
    await new S3Client({ region: 'us-east-1', endpoint, forcePathStyle: true }).send(
      new CreateBucketCommand({ Bucket: BUCKET }),
    );

    const env: WorkflowEnv = {
      NODE_ENV: 'test',
      SERVICE_NAME: 'workflow',
      PORT: 0,
      LOG_LEVEL: 'silent',
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: endpoint,
      INTERNAL_TOKEN_SECRET: SECRET,
      CATALOG_URL: 'http://catalog.invalid',
      CAMUNDA_REST_ADDRESS: camundaUrl,
      CAMUNDA_USERNAME: 'demo',
      CAMUNDA_PASSWORD: 'demo',
      WORKERS_ENABLED: true,
      EVENT_BUS_NAME: 'streampilot',
      NOTIFICATIONS_TOPIC_ARN: 'arn:aws:sns:us-east-1:000000000000:streampilot-notifications',
      UPLOADS_BUCKET: BUCKET,
      UPLOAD_URL_TTL_SEC: 300,
      MAX_UPLOAD_BYTES: 1024 ** 3,
      DEFAULT_MEDIA_KEY: 'sample:tears-of-steel',
      REVIEW_TIMEOUT: 'PT3S',
      AI_RESPONSE_TIMEOUT: 'PT1H',
    };
    const notifier = {
      send: (command: unknown) => {
        notifications.push(command);
        return Promise.resolve({});
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forEnv(env, { catalog, publisher, notifier })],
    }).compile();
    app = moduleRef.createNestApplication({ logger: ['error'] });
    configureApp(app, { title: 'workflow', description: 'test' });
    await app.init();
    events = app.get(WorkflowEventHandler);
    editorToken = await signInternalToken(editor, { secret: SECRET });
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([camunda.stop(), localstack.stop()]);
  });

  it('creates a draft and a pre-signed PUT that S3 accepts with the signed metadata', async () => {
    const res = await api()
      .post('/uploads')
      .set('x-internal-token', editorToken)
      .send({
        type: 'MOVIE',
        name: 'Upload Check',
        description: 'A brief that is long enough to keep.',
        fileName: 'my cut (final).mp4',
        contentType: 'video/mp4',
        sizeBytes: 11,
      })
      .expect(201);
    const ticket = res.body as {
      titleId: string;
      objectKey: string;
      uploadUrl: string;
      headers: Record<string, string>;
    };
    expect(ticket.objectKey).toBe(`uploads/${ticket.titleId}/my-cut-final-.mp4`);
    expect(catalog.titles.get(ticket.titleId)).toMatchObject({
      status: 'DRAFT',
      maturityRating: 'A',
      mediaKey: 'sample:tears-of-steel',
    });

    const put = await fetch(ticket.uploadUrl, {
      method: 'PUT',
      headers: ticket.headers,
      body: 'hello world',
    });
    expect(put.status).toBe(200);
    const head = await new S3Client({
      region: 'us-east-1',
      endpoint: localstack.getConnectionUri(),
      forcePathStyle: true,
    }).send(new HeadObjectCommand({ Bucket: BUCKET, Key: ticket.objectKey }));
    expect(head.Metadata).toEqual({ 'uploaded-by': editor.userId });

    // AWS S3 also rejects a body whose size differs from the signed content-length;
    // LocalStack does not check it, so that part is not asserted here.
  });

  it('validates uploads and requires an editor', async () => {
    await api()
      .post('/uploads')
      .set('x-internal-token', editorToken)
      .send({
        type: 'MOVIE',
        name: 'x',
        description: 'short',
        fileName: '../etc/passwd',
        contentType: 'text/plain',
        sizeBytes: 0,
      })
      .expect(400);
    const viewerToken = await signInternalToken(viewer, { secret: SECRET });
    await api().get('/reviews').set('x-internal-token', viewerToken).expect(403);
    await api().get('/reviews').expect(401);
  });

  it('runs upload -> enrich -> moderate -> review -> changes -> approve -> published', async () => {
    const titleId = await upload('Monsoon Heist');
    const first = await answerEnrichment(titleId, 1);
    expect(first.attempt).toBe(1);
    expect(catalog.titles.get(titleId)?.status).toBe('ENRICHING');
    await answerModeration(titleId, 1, 'NEEDS_ATTENTION');

    const taskKey = await openReview(titleId, 0);
    expect(catalog.titles.get(titleId)?.status).toBe('IN_REVIEW');
    const review = await api()
      .get(`/reviews/${taskKey}`)
      .set('x-internal-token', editorToken)
      .expect(200);
    expect(review.body).toMatchObject({
      titleId,
      revision: 0,
      maxRevisions: 2,
      proposal,
      model: 'test-model',
      confidence: 0.8,
      moderationResult: 'NEEDS_ATTENTION',
      flags: [{ code: 'VIOLENCE', severity: 'MEDIUM' }],
      current: { name: 'Monsoon Heist', status: 'IN_REVIEW', maturityRating: 'A' },
    });

    // The 3 s review timeout escalates once, and the review stays open.
    await eventually(
      () => notifications.find((n) => JSON.stringify(n).includes(titleId)),
      'escalation',
    );

    await api()
      .post(`/reviews/${taskKey}/decision`)
      .set('x-internal-token', editorToken)
      .send({ decision: 'REQUEST_CHANGES' })
      .expect(400);
    await api()
      .post(`/reviews/${taskKey}/decision`)
      .set('x-internal-token', editorToken)
      .send({ decision: 'REQUEST_CHANGES', notes: 'Tone down the violence in the synopsis.' })
      .expect(200);
    // Someone else deciding the same task now gets a 404.
    await api()
      .post(`/reviews/${taskKey}/decision`)
      .set('x-internal-token', editorToken)
      .send({ decision: 'APPROVE' })
      .expect(404);

    const second = await answerEnrichment(titleId, 2, {
      synopsis: 'A retired safecracker plans one last job.',
    });
    expect(second).toMatchObject({
      attempt: 2,
      reviewerNotes: 'Tone down the violence in the synopsis.',
    });
    await answerModeration(titleId, 2, 'OK');

    const secondKey = await openReview(titleId, 1);
    const again = await api()
      .get(`/reviews/${secondKey}`)
      .set('x-internal-token', editorToken)
      .expect(200);
    expect(again.body).toMatchObject({
      revision: 1,
      flags: [],
      previousNotes: 'Tone down the violence in the synopsis.',
    });

    await api()
      .post(`/reviews/${secondKey}/decision`)
      .set('x-internal-token', editorToken)
      .send({ decision: 'APPROVE', metadata: { genres: ['thriller'], maturityRating: 'UA16' } })
      .expect(200);

    const published = await eventually(
      () =>
        catalog.titles.get(titleId)?.status === 'PUBLISHED'
          ? catalog.titles.get(titleId)
          : undefined,
      'publication',
    );
    expect(published).toMatchObject({
      synopsis: 'A retired safecracker plans one last job.',
      genres: ['thriller'],
      maturityRating: 'UA16',
    });
    const publishWrites = catalog.writes.filter(
      (w) => w.titleId === titleId && w.by === editor.userId && w.action !== 'create',
    );
    expect(publishWrites.map((w) => w.action)).toEqual(['update', 'status']);

    // The same upload event again: the title is no longer a draft, so nothing restarts.
    const requestsBefore = publisher.ofType('TitleEnrichmentRequested').length;
    await events.handle(
      createEvent(
        'TitleUploaded.v1',
        {
          titleId,
          bucket: BUCKET,
          objectKey: `uploads/${titleId}/x.mp4`,
          contentType: 'video/mp4',
          sizeBytes: 5,
          uploadedBy: editor.userId,
        },
        { source: EVENT_SOURCES.onUpload },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(publisher.ofType('TitleEnrichmentRequested')).toHaveLength(requestsBefore);
  });

  it('rejects a title the moderation blocks, without a review', async () => {
    const titleId = await upload('Blocked Title');
    await answerEnrichment(titleId, 1);
    await answerModeration(titleId, 1, 'BLOCKED');
    await eventually(
      () => (catalog.titles.get(titleId)?.status === 'REJECTED' ? true : undefined),
      'rejection',
    );
    const res = await api().get('/reviews').set('x-internal-token', editorToken).expect(200);
    expect((res.body as { titleId: string }[]).some((r) => r.titleId === titleId)).toBe(false);
  });

  it('rejects on the editor decision, and 404s unknown tasks', async () => {
    const titleId = await upload('Editor Rejects');
    await answerEnrichment(titleId, 1);
    await answerModeration(titleId, 1, 'OK');
    const taskKey = await openReview(titleId, 0);
    await api()
      .post(`/reviews/${taskKey}/decision`)
      .set('x-internal-token', editorToken)
      .send({ decision: 'REJECT', notes: 'Not for our catalog.' })
      .expect(200);
    await eventually(
      () => (catalog.titles.get(titleId)?.status === 'REJECTED' ? true : undefined),
      'rejection',
    );
    await api().get('/reviews/123').set('x-internal-token', editorToken).expect(404);
    await api().get('/reviews/not-a-key').set('x-internal-token', editorToken).expect(404);
  });
});
