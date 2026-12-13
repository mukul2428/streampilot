import { createEvent, EVENT_SOURCES } from '@streampilot/contracts';
import { cacheKeys, type ResponseCache } from './cache';
import { invalidateForEvent } from './publish-events';

describe('invalidateForEvent', () => {
  it('drops every device home page and the title page when a title is published', async () => {
    const invalidate = jest.fn(() => Promise.resolve());
    const cache = { invalidate } as unknown as ResponseCache;
    await invalidateForEvent(
      cache,
      createEvent(
        'TitlePublished.v1',
        {
          titleId: '00000000-0000-4000-8000-000000000001',
          slug: 'night-heist',
          publishedAt: '2026-12-13T10:00:00Z',
          publishedBy: 'editor-1',
        },
        { source: EVENT_SOURCES.catalog },
      ),
    );
    expect(invalidate).toHaveBeenCalledWith(
      cacheKeys.home('WEB'),
      cacheKeys.home('MOBILE'),
      cacheKeys.home('SMART_TV'),
      cacheKeys.home('STB'),
      cacheKeys.titleBySlug('night-heist'),
    );
  });

  it('ignores other events', async () => {
    const invalidate = jest.fn(() => Promise.resolve());
    await invalidateForEvent(
      { invalidate } as unknown as ResponseCache,
      createEvent(
        'TitleModerationRequested.v1',
        {
          jobId: '00000000-0000-4000-8000-000000000002',
          titleId: '00000000-0000-4000-8000-000000000001',
          processInstanceKey: '1',
        },
        { source: EVENT_SOURCES.workflow },
      ),
    );
    expect(invalidate).not.toHaveBeenCalled();
  });
});
