import { Logger } from '@nestjs/common';
import { InMemoryEventPublisher } from '@streampilot/messaging';
import { HttpError } from '@streampilot/resilience';
import type { CatalogPort, CatalogTitle } from './catalog.client';
import type { ProcessVariables } from './process';
import { approvedPatch, JobHandlers, retryBackoffMs, type WorkerJob } from './workers';

const TITLE = '0b7e0c2a-1111-4c6d-8e7f-000000000001';

function fakeJob(
  variables: Partial<ProcessVariables>,
  headers: Record<string, unknown> = {},
  retries = 3,
): WorkerJob<string> & {
  completed?: Record<string, unknown>;
  failed?: { errorMessage: string; retries: number; retryBackoff?: number };
} {
  const job = {
    processInstanceKey: '2251799813685334',
    variables,
    customHeaders: headers,
    retries,
    completed: undefined as Record<string, unknown> | undefined,
    failed: undefined as
      { errorMessage: string; retries: number; retryBackoff?: number } | undefined,
    complete(output?: Record<string, unknown>) {
      job.completed = output ?? {};
      return Promise.resolve('completed');
    },
    fail(body: { errorMessage: string; retries: number; retryBackoff?: number }) {
      job.failed = body;
      return Promise.resolve('failed');
    },
  };
  return job;
}

function fakeCatalog(status = 'DRAFT') {
  const title = { id: TITLE, status } as CatalogTitle;
  const catalog = {
    getTitle: jest.fn(() => Promise.resolve({ ...title })),
    setStatus: jest.fn((_id: string, next: string) => {
      title.status = next;
      return Promise.resolve({ ...title });
    }),
    updateTitle: jest.fn(() => Promise.resolve({ ...title })),
    createDraft: jest.fn(),
  };
  return catalog as typeof catalog & CatalogPort;
}

function handlers(catalog = fakeCatalog()) {
  const events = new InMemoryEventPublisher();
  const notifier = { send: jest.fn(() => Promise.resolve({})) };
  return {
    events,
    notifier,
    catalog,
    jobs: new JobHandlers({ catalog, events, notifier, notificationsTopicArn: 'arn:topic' }),
  };
}

beforeAll(() => {
  Logger.overrideLogger(false);
});

describe('retryBackoffMs', () => {
  it('doubles as retries run out', () => {
    expect([2, 1, 0].map(retryBackoffMs)).toEqual([5_000, 10_000, 20_000]);
  });
});

describe('approvedPatch', () => {
  it('takes the proposal, overrides with the editor edits, and drops other fields', () => {
    const patch = approvedPatch({
      proposal: {
        synopsis: 'AI synopsis',
        shortSynopsis: 'AI short',
        genres: ['drama'],
        moods: ['tense'],
        tags: ['heist'],
        maturityRating: 'UA13',
      },
      metadata: { genres: ['thriller'], name: 'not allowed' } as never,
    });
    expect(patch).toEqual({
      synopsis: 'AI synopsis',
      shortSynopsis: 'AI short',
      genres: ['thriller'],
      moods: ['tense'],
      tags: ['heist'],
      maturityRating: 'UA13',
    });
  });

  it('drops repeated list entries, ignoring case', () => {
    const patch = approvedPatch({ metadata: { tags: ['heist', 'city', 'Heist'] } });
    expect(patch).toEqual({ tags: ['heist', 'city'] });
  });
});

describe('JobHandlers', () => {
  it('title-status sets the status from the task header, once', async () => {
    const { jobs, catalog } = handlers();
    const job = fakeJob({ titleId: TITLE }, { status: 'ENRICHING' });
    await jobs.status(job);
    await jobs.status(fakeJob({ titleId: TITLE }, { status: 'ENRICHING' }));
    expect(catalog.setStatus).toHaveBeenCalledTimes(1);
    expect(job.completed).toEqual({});
  });

  it('ai-enrich publishes a request with the round and the reviewer notes', async () => {
    const { jobs, events } = handlers();
    const job = fakeJob({
      titleId: TITLE,
      revision: 1,
      enrichRequests: 0,
      reviewerNotes: 'Less gore',
    });
    await jobs.enrich(job);
    const [request] = events.ofType('TitleEnrichmentRequested');
    expect(request?.data).toMatchObject({
      titleId: TITLE,
      attempt: 2,
      reviewerNotes: 'Less gore',
      processInstanceKey: '2251799813685334',
    });
    expect(job.completed).toEqual({ enrichJobId: request?.data.jobId, enrichRequests: 1 });
  });

  it('raises an incident after the third unanswered AI request', async () => {
    const { jobs, events } = handlers();
    const job = fakeJob({ titleId: TITLE, moderateRequests: 3 });
    await jobs.moderate(job);
    expect(events.events).toHaveLength(0);
    expect(job.failed).toMatchObject({ retries: 0 });
    expect(job.failed?.errorMessage).toMatch(/did not answer 3 moderation requests/);
  });

  it('uses a retry with backoff for transient errors, none for a catalog 4xx', async () => {
    const catalog = fakeCatalog();
    catalog.getTitle.mockRejectedValueOnce(new Error('socket hang up'));
    const { jobs } = handlers(catalog);
    const transient = fakeJob({ titleId: TITLE }, { status: 'IN_REVIEW' }, 3);
    await jobs.status(transient);
    expect(transient.failed).toEqual({
      errorMessage: 'socket hang up',
      retries: 2,
      retryBackoff: 5_000,
    });

    catalog.getTitle.mockRejectedValueOnce(
      new HttpError(404, 'http://catalog/titles/x', { code: 'TITLE_NOT_FOUND', message: 'gone' }),
    );
    const permanent = fakeJob({ titleId: TITLE }, { status: 'IN_REVIEW' }, 3);
    await jobs.status(permanent);
    expect(permanent.failed?.retries).toBe(0);
  });

  it('fails permanently when a required variable or header is missing', async () => {
    const { jobs } = handlers();
    const noHeader = fakeJob({ titleId: TITLE });
    await jobs.status(noHeader);
    expect(noHeader.failed?.retries).toBe(0);
    const noReviewer = fakeJob({ titleId: TITLE });
    await jobs.publish(noReviewer);
    expect(noReviewer.failed?.errorMessage).toBe('Process variable reviewedBy is missing');
  });

  it('publish-title saves the approved metadata and publishes as the reviewer', async () => {
    const catalog = fakeCatalog('IN_REVIEW');
    const { jobs } = handlers(catalog);
    const job = fakeJob({
      titleId: TITLE,
      reviewedBy: 'editor-1',
      reviewedByName: 'editor',
      metadata: { genres: ['drama'] },
    });
    await jobs.publish(job);
    const reviewer = { userId: 'editor-1', username: 'editor', roles: ['editor'] };
    expect(catalog.updateTitle).toHaveBeenCalledWith(TITLE, { genres: ['drama'] }, reviewer);
    expect(catalog.setStatus).toHaveBeenCalledWith(TITLE, 'PUBLISHED', reviewer);
    expect(job.completed).toEqual({});

    // A retry after a lost completion finds the title published and changes nothing.
    await jobs.publish(fakeJob({ titleId: TITLE, reviewedBy: 'editor-1' }));
    expect(catalog.setStatus).toHaveBeenCalledTimes(1);
  });

  it('escalate-review notifies the admins topic', async () => {
    const { jobs, notifier } = handlers();
    await jobs.escalate(fakeJob({ titleId: TITLE, reviewTimeout: 'PT48H' }));
    expect(notifier.send).toHaveBeenCalledWith(
      expect.objectContaining({
        TopicArn: 'arn:topic',
        Subject: 'StreamPilot: title review overdue',
      }),
    );
  });
});
