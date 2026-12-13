import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createEvent, EVENT_SOURCES } from '@streampilot/contracts';
import { EventBridgePublisher, type EventPublisher } from '@streampilot/messaging';
import type { S3Event } from 'aws-lambda';
import { eventIdFor, parseRecord, UPLOADED_BY_METADATA } from './upload';

export interface Dependencies {
  s3: Pick<S3Client, 'send'>;
  publisher: EventPublisher;
  log?: (message: string, details: Record<string, unknown>) => void;
}

export interface UploadResult {
  published: number;
  skipped: number;
}

// Lambda ships stdout to CloudWatch Logs; one JSON line per message keeps it queryable.
const jsonLog = (message: string, details: Record<string, unknown>): void => {
  // eslint-disable-next-line no-console -- stdout is the Lambda log sink
  console.log(JSON.stringify({ message, ...details }));
};

/**
 * Turn S3 ObjectCreated records into TitleUploaded.v1 events. A record we cannot use (wrong key
 * shape, no uploader) is logged and skipped: retrying would not fix it. S3 or EventBridge errors
 * are thrown so Lambda retries the invocation; the stable event id makes the retry harmless.
 */
export function createHandler(deps: Dependencies) {
  const log = deps.log ?? jsonLog;
  return async (event: S3Event): Promise<UploadResult> => {
    const result: UploadResult = { published: 0, skipped: 0 };
    for (const record of event.Records) {
      const upload = parseRecord(record);
      if (!upload) {
        log('skipped: not a title upload', { key: record.s3.object.key });
        result.skipped += 1;
        continue;
      }
      const head = await deps.s3.send(
        new HeadObjectCommand({ Bucket: upload.bucket, Key: upload.key }),
      );
      const uploadedBy = head.Metadata?.[UPLOADED_BY_METADATA];
      if (!uploadedBy) {
        log('skipped: upload has no uploaded-by metadata', { key: upload.key });
        result.skipped += 1;
        continue;
      }
      const uploaded = createEvent(
        'TitleUploaded.v1',
        {
          titleId: upload.titleId,
          bucket: upload.bucket,
          objectKey: upload.key,
          contentType: head.ContentType ?? 'application/octet-stream',
          sizeBytes: head.ContentLength ?? upload.sizeBytes,
          uploadedBy,
        },
        { source: EVENT_SOURCES.onUpload, id: eventIdFor(upload), correlationId: upload.titleId },
      );
      await deps.publisher.publish(uploaded);
      log('published TitleUploaded', { titleId: upload.titleId, eventId: uploaded.id });
      result.published += 1;
    }
    return result;
  };
}

// Clients are created once per Lambda container and reused across invocations.
// AWS_ENDPOINT_URL (set by LocalStack inside its Lambda containers) points the SDK at LocalStack.
let defaultHandler: ((event: S3Event) => Promise<UploadResult>) | undefined;

export function handler(event: S3Event): Promise<UploadResult> {
  defaultHandler ??= createHandler({
    s3: new S3Client({ forcePathStyle: true }),
    publisher: new EventBridgePublisher(
      new EventBridgeClient({}),
      process.env.EVENT_BUS_NAME ?? 'streampilot',
    ),
  });
  return defaultHandler(event);
}
