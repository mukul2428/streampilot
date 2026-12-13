import { createHash } from 'node:crypto';
import type { S3EventRecord } from 'aws-lambda';

/** Upload keys are `uploads/<titleId>/<fileName>`; the workflow service presigns exactly this shape. */
const UPLOAD_KEY =
  /^uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[^/]+$/i;

/** The presigned PUT signs this metadata, so the browser cannot change it. */
export const UPLOADED_BY_METADATA = 'uploaded-by';

export interface UploadedObject {
  bucket: string;
  key: string;
  titleId: string;
  sizeBytes: number;
  /** S3's per-key ordering token: the same upload delivered twice has the same value. */
  sequencer: string;
}

/** S3 URL-encodes keys in event notifications, with '+' for spaces. */
export function decodeKey(rawKey: string): string {
  return decodeURIComponent(rawKey.replace(/\+/g, ' '));
}

/** The upload a record describes, or null when the key is not a title upload. */
export function parseRecord(record: S3EventRecord): UploadedObject | null {
  const key = decodeKey(record.s3.object.key);
  const match = UPLOAD_KEY.exec(key);
  if (!match?.[1]) {
    return null;
  }
  return {
    bucket: record.s3.bucket.name,
    key,
    titleId: match[1].toLowerCase(),
    sizeBytes: record.s3.object.size,
    sequencer: record.s3.object.sequencer,
  };
}

/**
 * A stable event id for one upload: S3 delivers notifications at least once, and the
 * workflow uses the event id as the Camunda message id, so a redelivery starts nothing new.
 * The hash is shaped as a UUID because the envelope requires one.
 */
export function eventIdFor(upload: UploadedObject): string {
  const hex = createHash('sha256')
    .update(`${upload.bucket}/${upload.key}#${upload.sequencer}`)
    .digest('hex');
  // Version nibble 5 and RFC 4122 variant bits, as in a name-based UUID.
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
