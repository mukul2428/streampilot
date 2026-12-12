import { SAMPLE_STREAM_KEYS } from '@streampilot/seed-data';
import { createS3Client, ManifestResolver, SAMPLE_STREAMS, UnknownMediaError } from './media';
import { isFinished, resumePosition } from './progress.repository';

describe('ManifestResolver', () => {
  const resolver = new ManifestResolver(
    createS3Client({ region: 'us-east-1', endpoint: 'http://localhost:4566' }),
    'streampilot-media',
    600,
  );

  it('maps every seeded sample key to a public HLS stream', async () => {
    for (const key of SAMPLE_STREAM_KEYS) {
      await expect(resolver.resolve(`sample:${key}`)).resolves.toBe(SAMPLE_STREAMS[key]);
    }
  });

  it('rejects unknown sample streams', async () => {
    await expect(resolver.resolve('sample:nope')).rejects.toThrow(UnknownMediaError);
  });

  it('pre-signs S3 keys, path-style for LocalStack', async () => {
    process.env.AWS_ACCESS_KEY_ID ??= 'test';
    process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
    const url = new URL(await resolver.resolve('titles/abc/master.m3u8'));
    expect(url.origin).toBe('http://localhost:4566');
    expect(url.pathname).toBe('/streampilot-media/titles/abc/master.m3u8');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('watch progress rules', () => {
  it('treats the last minute or last 5% as finished', () => {
    expect(isFinished(7140, 7200)).toBe(true);
    expect(isFinished(7000, 7200)).toBe(true); // last 5% of a 2h film = its end credits
    expect(isFinished(6800, 7200)).toBe(false);
    expect(isFinished(570, 600)).toBe(true);
    expect(isFinished(100, undefined)).toBe(false);
  });

  it('resumes only meaningful positions', () => {
    const base = { titleId: 't', updatedAt: '', durationSec: 3600 };
    expect(resumePosition(undefined)).toBe(0);
    expect(resumePosition({ ...base, positionSec: 12, completed: false })).toBe(0);
    expect(resumePosition({ ...base, positionSec: 1234.7, completed: false })).toBe(1234);
    expect(resumePosition({ ...base, positionSec: 3590, completed: true })).toBe(0);
  });
});
