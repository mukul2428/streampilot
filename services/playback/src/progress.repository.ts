import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

/*
 * Playback's own table (database per service):
 *   PK USER#<userId>   SK PROGRESS#<titleId>   positionSec, durationSec, completed, updatedAt
 */

export interface WatchProgress {
  titleId: string;
  positionSec: number;
  durationSec?: number;
  completed: boolean;
  updatedAt: string;
}

/** Treat the last minute (or last 5%) as "finished": credits are not worth resuming. */
export function isFinished(positionSec: number, durationSec: number | undefined): boolean {
  if (durationSec === undefined || durationSec <= 0) return false;
  return positionSec >= Math.min(durationSec - 60, durationSec * 0.95);
}

/** Where to resume: nowhere if barely started or finished. */
export function resumePosition(progress: WatchProgress | undefined): number {
  if (!progress || progress.completed || progress.positionSec < 30) return 0;
  return Math.floor(progress.positionSec);
}

export function createDocumentClient(options: {
  region: string;
  endpoint?: string;
}): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(
    new DynamoDBClient({
      region: options.region,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    }),
    { marshallOptions: { removeUndefinedValues: true } },
  );
}

const key = (userId: string, titleId: string) => ({
  PK: `USER#${userId}`,
  SK: `PROGRESS#${titleId}`,
});

export class ProgressRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async get(userId: string, titleId: string): Promise<WatchProgress | undefined> {
    const result = await this.db.send(
      new GetCommand({ TableName: this.table, Key: key(userId, titleId) }),
    );
    return result.Item ? toProgress(result.Item) : undefined;
  }

  async save(
    userId: string,
    update: { titleId: string; positionSec: number; durationSec?: number; completed?: boolean },
  ): Promise<WatchProgress> {
    const completed = update.completed ?? isFinished(update.positionSec, update.durationSec);
    const result = await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: key(userId, update.titleId),
        UpdateExpression:
          'SET titleId = :titleId, positionSec = :position, completed = :completed, updatedAt = :now' +
          (update.durationSec === undefined ? '' : ', durationSec = :duration'),
        ExpressionAttributeValues: {
          ':titleId': update.titleId,
          ':position': Math.max(0, Math.floor(update.positionSec)),
          ':completed': completed,
          ':now': new Date().toISOString(),
          ...(update.durationSec === undefined
            ? {}
            : { ':duration': Math.floor(update.durationSec) }),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return toProgress(result.Attributes ?? {});
  }

  /** Titles started but not finished, most recent first. */
  async inProgress(userId: string, limit: number): Promise<WatchProgress[]> {
    const items: WatchProgress[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
          ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':prefix': 'PROGRESS#' },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...(page.Items ?? []).map(toProgress));
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    return items
      .filter((item) => !item.completed && item.positionSec >= 30)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }
}

function toProgress(item: Record<string, unknown>): WatchProgress {
  return {
    titleId: String(item.titleId),
    positionSec: Number(item.positionSec ?? 0),
    ...(typeof item.durationSec === 'number' ? { durationSec: item.durationSec } : {}),
    completed: item.completed === true,
    updatedAt: String(item.updatedAt),
  };
}
