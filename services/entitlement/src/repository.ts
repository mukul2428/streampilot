import { randomUUID } from 'node:crypto';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { type DeviceType, type Plan, type StreamSlot, type TitleGrant } from './rules';

/*
 * Single-table design (spec 6.2). One partition per user keeps everything a
 * request needs in one Query:
 *
 *   PK            SK                  attributes
 *   USER#<id>     PROFILE             plan, country, deviceCount, createdAt
 *   USER#<id>     ENT#<titleId>       grantType, validFrom, validTo
 *   USER#<id>     DEVICE#<deviceId>   deviceType, name, registeredAt, lastSeen   (GSI1: DEVICE#<id> → USER#<id>)
 *   USER#<id>     SESSION#<slot>      sessionId, titleId, deviceId, startedAt, ttl
 *
 * Sessions are keyed by slot number (0..maxStreams-1), not session id: claiming
 * a slot is one conditional write, so the concurrency limit holds under races.
 */

export interface Profile {
  userId: string;
  plan: Plan;
  country: string;
  deviceCount: number;
  createdAt: string;
}

export interface Device {
  deviceId: string;
  deviceType: DeviceType;
  name: string;
  registeredAt: string;
  lastSeen: string;
}

export class DeviceLimitError extends Error {}
export class DeviceOwnedElsewhereError extends Error {}
export class SlotTakenError extends Error {}

const userPk = (userId: string) => `USER#${userId}`;
const PROFILE_SK = 'PROFILE';
const grantSk = (titleId: string) => `ENT#${titleId}`;
const deviceSk = (deviceId: string) => `DEVICE#${deviceId}`;
const slotSk = (slot: number) => `SESSION#${String(slot).padStart(2, '0')}`;

type Item = Record<string, unknown>;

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

export class EntitlementRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  // ---- profile -----------------------------------------------------------

  /** Read the profile, creating it on first sight with the default plan. */
  async getOrCreateProfile(userId: string, defaultPlan: Plan): Promise<Profile> {
    const existing = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: userPk(userId), SK: PROFILE_SK },
        ConsistentRead: true,
      }),
    );
    if (existing.Item) return toProfile(existing.Item);

    const profile: Profile = {
      userId,
      plan: defaultPlan,
      country: 'IN',
      deviceCount: 0,
      createdAt: new Date().toISOString(),
    };
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { PK: userPk(userId), SK: PROFILE_SK, ...profile },
          ConditionExpression: 'attribute_not_exists(PK)',
        }),
      );
      return profile;
    } catch (error) {
      // Another request created it first: read theirs.
      if (error instanceof ConditionalCheckFailedException)
        return this.getOrCreateProfile(userId, defaultPlan);
      throw error;
    }
  }

  async setPlan(userId: string, plan: Plan, defaultPlan: Plan): Promise<Profile> {
    await this.getOrCreateProfile(userId, defaultPlan);
    const result = await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: userPk(userId), SK: PROFILE_SK },
        UpdateExpression: 'SET #plan = :plan',
        ExpressionAttributeNames: { '#plan': 'plan' },
        ExpressionAttributeValues: { ':plan': plan },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return toProfile(result.Attributes ?? {});
  }

  /** Seed and admin use: write a profile as given. */
  async putProfile(profile: Omit<Profile, 'deviceCount'>): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: userPk(profile.userId), SK: PROFILE_SK },
        UpdateExpression:
          'SET userId = :userId, #plan = :plan, country = :country, createdAt = if_not_exists(createdAt, :createdAt), deviceCount = if_not_exists(deviceCount, :zero)',
        ExpressionAttributeNames: { '#plan': 'plan' },
        ExpressionAttributeValues: {
          ':userId': profile.userId,
          ':plan': profile.plan,
          ':country': profile.country,
          ':createdAt': profile.createdAt,
          ':zero': 0,
        },
      }),
    );
  }

  // ---- everything for one user ---------------------------------------------

  /** One Query returns the whole user partition: profile, grants, devices, slots. */
  /**
   * Everything stored for a user, in one Query: the whole partition holds the profile, grants,
   * devices and stream slots (single-table design). `profile` is undefined for a new user.
   */
  async loadUser(userId: string): Promise<{
    profile: Profile | undefined;
    grants: TitleGrant[];
    devices: Device[];
    slots: StreamSlot[];
  }> {
    const items: Item[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: { ':pk': userPk(userId) },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...(page.Items ?? []));
      startKey = page.LastEvaluatedKey;
    } while (startKey);

    const bySk = (prefix: string) => items.filter((item) => String(item.SK).startsWith(prefix));
    const profile = items.find((item) => item.SK === PROFILE_SK);
    return {
      profile: profile ? toProfile(profile) : undefined,
      grants: bySk('ENT#').map(toGrant),
      devices: bySk('DEVICE#').map(toDevice),
      slots: bySk('SESSION#').map(toSlot),
    };
  }

  // ---- grants ----------------------------------------------------------------

  async putGrant(userId: string, grant: TitleGrant): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { PK: userPk(userId), SK: grantSk(grant.titleId), ...grant },
      }),
    );
  }

  // ---- devices -----------------------------------------------------------------

  async findDeviceOwner(deviceId: string): Promise<string | undefined> {
    const result = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': deviceSk(deviceId) },
        Limit: 1,
      }),
    );
    const owner: unknown = result.Items?.[0]?.GSI1SK;
    return typeof owner === 'string' ? owner.replace(/^USER#/, '') : undefined;
  }

  /**
   * Register a device, or refresh it if this user already has it. The device
   * item and the profile's deviceCount change in one transaction, and the count
   * is conditional, so the 5-device limit holds even under concurrent requests.
   */
  async upsertDevice(
    userId: string,
    device: { deviceId: string; deviceType: DeviceType; name: string },
    maxDevices: number,
  ): Promise<{ device: Device; created: boolean }> {
    const owner = await this.findDeviceOwner(device.deviceId);
    if (owner !== undefined && owner !== userId) throw new DeviceOwnedElsewhereError();

    const now = new Date().toISOString();
    if (owner === userId) {
      const result = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: userPk(userId), SK: deviceSk(device.deviceId) },
          UpdateExpression: 'SET deviceType = :type, #name = :name, lastSeen = :now',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeNames: { '#name': 'name' },
          ExpressionAttributeValues: {
            ':type': device.deviceType,
            ':name': device.name,
            ':now': now,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return { device: toDevice(result.Attributes ?? {}), created: false };
    }

    const item: Device = { ...device, registeredAt: now, lastSeen: now };
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: { PK: userPk(userId), SK: PROFILE_SK },
                UpdateExpression: 'SET deviceCount = deviceCount + :one',
                ConditionExpression: 'deviceCount < :max',
                ExpressionAttributeValues: { ':one': 1, ':max': maxDevices },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: {
                  PK: userPk(userId),
                  SK: deviceSk(device.deviceId),
                  GSI1PK: deviceSk(device.deviceId),
                  GSI1SK: userPk(userId),
                  ...item,
                },
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
          ],
        }),
      );
      return { device: item, created: true };
    } catch (error) {
      if (error instanceof TransactionCanceledException) {
        const [countCheck, putCheck] = error.CancellationReasons ?? [];
        if (countCheck?.Code === 'ConditionalCheckFailed') throw new DeviceLimitError();
        // The same device registered concurrently: treat as success on retry.
        if (putCheck?.Code === 'ConditionalCheckFailed')
          return this.upsertDevice(userId, device, maxDevices);
      }
      throw error;
    }
  }

  /** Remove a device and decrement the count, atomically. Returns false if it was not registered. */
  async deleteDevice(userId: string, deviceId: string): Promise<boolean> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.table,
                Key: { PK: userPk(userId), SK: deviceSk(deviceId) },
                ConditionExpression: 'attribute_exists(PK)',
              },
            },
            {
              Update: {
                TableName: this.table,
                Key: { PK: userPk(userId), SK: PROFILE_SK },
                UpdateExpression: 'SET deviceCount = deviceCount - :one',
                ConditionExpression: 'deviceCount > :zero',
                ExpressionAttributeValues: { ':one': 1, ':zero': 0 },
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof TransactionCanceledException) return false;
      throw error;
    }
  }

  async touchDevice(userId: string, deviceId: string): Promise<void> {
    await this.db
      .send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: userPk(userId), SK: deviceSk(deviceId) },
          UpdateExpression: 'SET lastSeen = :now',
          ConditionExpression: 'attribute_exists(PK)',
          ExpressionAttributeValues: { ':now': new Date().toISOString() },
        }),
      )
      .catch((error: unknown) => {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      });
  }

  // ---- stream slots -------------------------------------------------------------

  /**
   * Claim a slot for a new stream. Succeeds only if the slot is empty or its
   * session has expired; if two devices race for the last slot, exactly one wins.
   */
  async claimSlot(
    userId: string,
    slot: number,
    session: { titleId: string; deviceId: string },
    ttlSec: number,
    nowSec: number,
  ): Promise<StreamSlot> {
    const item: StreamSlot = {
      slot,
      sessionId: randomUUID(),
      titleId: session.titleId,
      deviceId: session.deviceId,
      startedAt: new Date(nowSec * 1000).toISOString(),
      ttl: nowSec + ttlSec,
    };
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { PK: userPk(userId), SK: slotSk(slot), ...item },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl < :now',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': nowSec },
        }),
      );
      return item;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) throw new SlotTakenError();
      throw error;
    }
  }

  /** Hand a device's own slot to its new title: only if that device still holds it. */
  async replaceSlot(
    userId: string,
    current: StreamSlot,
    titleId: string,
    ttlSec: number,
    nowSec: number,
  ): Promise<StreamSlot> {
    const item: StreamSlot = {
      ...current,
      sessionId: randomUUID(),
      titleId,
      startedAt: new Date(nowSec * 1000).toISOString(),
      ttl: nowSec + ttlSec,
    };
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { PK: userPk(userId), SK: slotSk(current.slot), ...item },
          ConditionExpression: 'sessionId = :previous',
          ExpressionAttributeValues: { ':previous': current.sessionId },
        }),
      );
      return item;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) throw new SlotTakenError();
      throw error;
    }
  }

  /** Extend a live session. Returns undefined if it expired or was taken over. */
  async extendSlot(
    userId: string,
    slot: StreamSlot,
    ttlSec: number,
    nowSec: number,
  ): Promise<StreamSlot | undefined> {
    try {
      const result = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: userPk(userId), SK: slotSk(slot.slot) },
          UpdateExpression: 'SET #ttl = :ttl',
          ConditionExpression: 'sessionId = :sessionId AND #ttl >= :now',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: {
            ':ttl': nowSec + ttlSec,
            ':sessionId': slot.sessionId,
            ':now': nowSec,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return toSlot(result.Attributes ?? {});
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return undefined;
      throw error;
    }
  }

  /** Free a slot, only if it still belongs to this session. */
  async releaseSlot(userId: string, slot: StreamSlot): Promise<boolean> {
    try {
      await this.db.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { PK: userPk(userId), SK: slotSk(slot.slot) },
          ConditionExpression: 'sessionId = :sessionId',
          ExpressionAttributeValues: { ':sessionId': slot.sessionId },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }
}

function toProfile(item: Item): Profile {
  return {
    userId: String(item.userId),
    plan: item.plan as Plan,
    country: typeof item.country === 'string' ? item.country : 'IN',
    deviceCount: Number(item.deviceCount ?? 0),
    createdAt: String(item.createdAt),
  };
}

function toGrant(item: Item): TitleGrant {
  return {
    titleId: String(item.titleId),
    grantType: String(item.grantType),
    validFrom: String(item.validFrom),
    ...(typeof item.validTo === 'string' ? { validTo: item.validTo } : {}),
  };
}

function toDevice(item: Item): Device {
  return {
    deviceId: String(item.deviceId),
    deviceType: item.deviceType as DeviceType,
    name: String(item.name),
    registeredAt: String(item.registeredAt),
    lastSeen: String(item.lastSeen),
  };
}

function toSlot(item: Item): StreamSlot {
  return {
    slot: Number(item.slot),
    sessionId: String(item.sessionId),
    titleId: String(item.titleId),
    deviceId: String(item.deviceId),
    startedAt: String(item.startedAt),
    ttl: Number(item.ttl),
  };
}
