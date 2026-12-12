import {
  createEvent,
  EVENT_KEYS,
  EVENT_SOURCES,
  eventDataSchemas,
  eventKeyOf,
  EventValidationError,
  isEventKey,
  parseEvent,
  validateEvent,
  type EventDataMap,
  type EventKey,
} from '../index';

const titleId = '3f1c9a52-6a0e-4f43-9a51-0b8f3b4cf1d2';
const jobId = '9b2f7f0e-1c4a-4b8e-8d3a-6f5e2d1c0b9a';

/** One valid payload per event. Typed against the generated map, so a schema change breaks the build here too. */
const samples: { [K in EventKey]: EventDataMap[K] } = {
  'TitleUploaded.v1': {
    titleId,
    bucket: 'streampilot-uploads',
    objectKey: `uploads/${titleId}/trailer.mp4`,
    contentType: 'video/mp4',
    sizeBytes: 1_048_576,
    uploadedBy: 'editor-1',
  },
  'TitleEnrichmentRequested.v1': {
    jobId,
    titleId,
    processInstanceKey: '2251799813685249',
    attempt: 1,
  },
  'TitleEnriched.v1': {
    jobId,
    titleId,
    processInstanceKey: '2251799813685249',
    proposal: {
      synopsis: 'Two strangers become friends on a long train journey.',
      shortSynopsis: 'A friendship on rails.',
      genres: ['Drama'],
      moods: ['feel-good'],
      tags: ['friendship', 'travel'],
      maturityRating: 'UA7',
    },
    model: 'fake-large',
    promptVersion: 'metadata@1',
    confidence: 0.82,
  },
  'TitleModerationRequested.v1': { jobId, titleId, processInstanceKey: '2251799813685249' },
  'TitleModerated.v1': {
    jobId,
    titleId,
    processInstanceKey: '2251799813685249',
    result: 'NEEDS_ATTENTION',
    flags: [
      {
        code: 'MATURITY_MISMATCH',
        severity: 'MEDIUM',
        message: 'Violence suggests UA13',
        field: 'maturityRating',
      },
    ],
    model: 'fake-small',
    promptVersion: 'moderation@1',
  },
  'TitlePublished.v1': {
    titleId,
    slug: 'the-long-train',
    publishedAt: '2026-12-01T10:00:00.000Z',
    publishedBy: 'editor-1',
  },
  'PlaybackError.v1': {
    titleId,
    windowStart: '2026-12-01T10:00:00.000Z',
    windowEnd: '2026-12-01T10:05:00.000Z',
    starts: 200,
    errors: 30,
    errorRate: 0.15,
    threshold: 0.05,
    topErrorCodes: [{ code: 'MANIFEST_404', count: 25 }],
  },
};

describe('event contracts', () => {
  it('has a schema and a sample for every event key', () => {
    expect(Object.keys(eventDataSchemas).sort()).toEqual([...EVENT_KEYS].sort());
    expect(Object.keys(samples).sort()).toEqual([...EVENT_KEYS].sort());
  });

  it.each(EVENT_KEYS)('creates and validates %s', (key) => {
    const event = createEvent(key, samples[key], {
      source: EVENT_SOURCES.workflow,
      correlationId: titleId,
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });

    expect(eventKeyOf(event)).toBe(key);
    expect(validateEvent(JSON.parse(JSON.stringify(event)))).toEqual({ valid: true, event });
  });

  it('fills id and time, and keeps given ones', () => {
    const generated = createEvent('TitlePublished.v1', samples['TitlePublished.v1'], {
      source: EVENT_SOURCES.catalog,
    });
    expect(generated.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(generated).not.toHaveProperty('traceparent');

    const fixed = createEvent('TitlePublished.v1', samples['TitlePublished.v1'], {
      source: EVENT_SOURCES.catalog,
      id: jobId,
      time: new Date('2026-01-01T00:00:00Z'),
    });
    expect(fixed).toMatchObject({
      id: jobId,
      time: '2026-01-01T00:00:00.000Z',
      type: 'TitlePublished',
      version: 1,
    });
  });

  it('rejects a payload that breaks the schema, naming the field', () => {
    const bad = { ...samples['TitleEnriched.v1'], confidence: 1.5, extra: true };
    expect(() =>
      createEvent('TitleEnriched.v1', bad as EventDataMap['TitleEnriched.v1'], {
        source: EVENT_SOURCES.ai,
      }),
    ).toThrow(EventValidationError);

    const result = validateEvent({
      id: jobId,
      type: 'TitleEnriched',
      version: 1,
      source: 'streampilot.ai',
      time: '2026-01-01T00:00:00Z',
      data: bad,
    });
    expect(result.valid).toBe(false);
    expect(!result.valid && result.errors).toEqual(
      expect.arrayContaining([
        'data/ must NOT have additional properties',
        'data/confidence must be <= 1',
      ]),
    );
  });

  it('rejects a malformed envelope', () => {
    const result = validateEvent({
      id: 'not-a-uuid',
      type: 'TitlePublished',
      version: 1,
      source: 'evil',
      data: {},
    });
    expect(result.valid).toBe(false);
    expect(!result.valid && result.errors.join(' ')).toMatch(/envelope.*(format|pattern|required)/);
  });

  it('rejects an unknown event type or version', () => {
    const envelope = {
      id: jobId,
      type: 'TitlePublished',
      version: 99,
      source: 'streampilot.catalog',
      time: '2026-01-01T00:00:00Z',
      data: {},
    };
    expect(validateEvent(envelope)).toEqual({
      valid: false,
      errors: ['unknown event TitlePublished.v99'],
    });
    expect(() => parseEvent(envelope)).toThrow('unknown event TitlePublished.v99');
  });

  it('recognises event keys', () => {
    expect(isEventKey('TitleUploaded.v1')).toBe(true);
    expect(isEventKey('TitleUploaded.v2')).toBe(false);
  });
});
