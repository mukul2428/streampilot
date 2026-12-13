import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { validateEvent } from '@streampilot/contracts';
import { InMemoryEventPublisher } from '@streampilot/messaging';
import type { S3EventRecord } from 'aws-lambda';
import { createHandler } from './handler';
import { decodeKey, eventIdFor, parseRecord } from './upload';

const TITLE_ID = '6f1c2d3e-4a5b-4c6d-8e7f-901234567890';
const EDITOR_ID = 'b2b2b2b2-0000-4000-8000-000000000002';

function record(key: string, size = 1024, sequencer = '0055AED6DCD90281E5'): S3EventRecord {
  return {
    s3: {
      bucket: { name: 'streampilot-uploads' },
      object: { key, size, sequencer },
    },
  } as unknown as S3EventRecord;
}

function s3Returning(head: {
  Metadata?: Record<string, string>;
  ContentType?: string;
  ContentLength?: number;
}) {
  const send = jest.fn((command: unknown) => {
    expect(command).toBeInstanceOf(HeadObjectCommand);
    return Promise.resolve(head);
  });
  return { send };
}

const quiet = (): void => undefined;

describe('parseRecord', () => {
  it('reads the title id from an upload key', () => {
    expect(parseRecord(record(`uploads/${TITLE_ID.toUpperCase()}/trailer.mp4`))).toEqual({
      bucket: 'streampilot-uploads',
      key: `uploads/${TITLE_ID.toUpperCase()}/trailer.mp4`,
      titleId: TITLE_ID,
      sizeBytes: 1024,
      sequencer: '0055AED6DCD90281E5',
    });
  });

  it('decodes URL-encoded keys', () => {
    expect(decodeKey('uploads/x/my+film%281%29.mp4')).toBe('uploads/x/my film(1).mp4');
    expect(parseRecord(record(`uploads/${TITLE_ID}/my+film.mp4`))?.key).toBe(
      `uploads/${TITLE_ID}/my film.mp4`,
    );
  });

  it.each(['other/file.mp4', 'uploads/not-a-uuid/file.mp4', `uploads/${TITLE_ID}/a/b.mp4`])(
    'ignores %s',
    (key) => {
      expect(parseRecord(record(key))).toBeNull();
    },
  );
});

describe('eventIdFor', () => {
  it('is a stable UUID per upload', () => {
    const upload = parseRecord(record(`uploads/${TITLE_ID}/a.mp4`));
    const again = parseRecord(record(`uploads/${TITLE_ID}/a.mp4`));
    const reupload = parseRecord(record(`uploads/${TITLE_ID}/a.mp4`, 1024, '0055AED6DCD90281FF'));
    if (!upload || !again || !reupload) throw new Error('expected uploads');
    expect(eventIdFor(upload)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(eventIdFor(again)).toBe(eventIdFor(upload));
    expect(eventIdFor(reupload)).not.toBe(eventIdFor(upload));
  });
});

describe('handler', () => {
  it('publishes a valid TitleUploaded event per upload', async () => {
    const publisher = new InMemoryEventPublisher();
    const s3 = s3Returning({
      Metadata: { 'uploaded-by': EDITOR_ID },
      ContentType: 'video/mp4',
      ContentLength: 2048,
    });
    const handle = createHandler({ s3, publisher, log: quiet });

    const result = await handle({ Records: [record(`uploads/${TITLE_ID}/trailer.mp4`)] });

    expect(result).toEqual({ published: 1, skipped: 0 });
    const [event] = publisher.ofType('TitleUploaded');
    expect(validateEvent(event).valid).toBe(true);
    expect(event?.source).toBe('streampilot.on-upload');
    expect(event?.correlationId).toBe(TITLE_ID);
    expect(event?.data).toEqual({
      titleId: TITLE_ID,
      bucket: 'streampilot-uploads',
      objectKey: `uploads/${TITLE_ID}/trailer.mp4`,
      contentType: 'video/mp4',
      sizeBytes: 2048,
      uploadedBy: EDITOR_ID,
    });
  });

  it('falls back to the event size and a generic content type', async () => {
    const publisher = new InMemoryEventPublisher();
    const handle = createHandler({
      s3: s3Returning({ Metadata: { 'uploaded-by': EDITOR_ID } }),
      publisher,
      log: quiet,
    });
    await handle({ Records: [record(`uploads/${TITLE_ID}/a.bin`, 77)] });
    expect(publisher.ofType('TitleUploaded')[0]?.data).toMatchObject({
      contentType: 'application/octet-stream',
      sizeBytes: 77,
    });
  });

  it('skips foreign keys and uploads without an uploader', async () => {
    const publisher = new InMemoryEventPublisher();
    const log = jest.fn();
    const s3 = s3Returning({ Metadata: {} });
    const handle = createHandler({ s3, publisher, log });

    const result = await handle({
      Records: [record('thumbnails/x.png'), record(`uploads/${TITLE_ID}/a.mp4`)],
    });

    expect(result).toEqual({ published: 0, skipped: 2 });
    expect(publisher.events).toHaveLength(0);
    expect(s3.send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'skipped: upload has no uploaded-by metadata',
      expect.anything(),
    );
  });

  it('throws on S3 errors so Lambda retries', async () => {
    const handle = createHandler({
      s3: { send: jest.fn().mockRejectedValue(new Error('S3 down')) },
      publisher: new InMemoryEventPublisher(),
      log: quiet,
    });
    await expect(handle({ Records: [record(`uploads/${TITLE_ID}/a.mp4`)] })).rejects.toThrow(
      'S3 down',
    );
  });
});
