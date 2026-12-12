import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Public, CORS-enabled HLS test streams. Seeded titles carry `sample:<name>`
 * media keys so the demo plays real adaptive video without hosting any.
 */
export const SAMPLE_STREAMS: Readonly<Record<string, string>> = {
  'big-buck-bunny': 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  'tears-of-steel': 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
  'angel-one': 'https://storage.googleapis.com/shaka-demo-assets/angel-one-hls/hls.m3u8',
  'mux-test': 'https://test-streams.mux.dev/test_001/stream.m3u8',
  'tears-of-steel-usp':
    'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
};

export class UnknownMediaError extends Error {}

/**
 * Turn a title's media key into a URL the player can fetch:
 * - `sample:<name>` → a public test stream;
 * - anything else  → an S3 key, served through a short-lived pre-signed GET
 *   (CloudFront signed URLs replace this on AWS, Phase 6).
 */
export class ManifestResolver {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly ttlSec: number,
  ) {}

  async resolve(mediaKey: string): Promise<string> {
    if (mediaKey.startsWith('sample:')) {
      const url = SAMPLE_STREAMS[mediaKey.slice('sample:'.length)];
      if (url === undefined) throw new UnknownMediaError(`Unknown sample stream: ${mediaKey}`);
      return url;
    }
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.bucket, Key: mediaKey }), {
      expiresIn: this.ttlSec,
    });
  }
}

export function createS3Client(options: { region: string; endpoint?: string }): S3Client {
  return new S3Client({
    region: options.region,
    ...(options.endpoint
      ? // LocalStack serves buckets by path (localhost:4566/<bucket>/<key>), not by subdomain.
        { endpoint: options.endpoint, forcePathStyle: true }
      : {}),
  });
}
