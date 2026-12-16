import { Field, Float, ID, InputType, Int, ObjectType, registerEnumType } from '@nestjs/graphql';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

/*
 * GraphQL schema, code-first (spec 7.1). The generated SDL is committed as
 * services/bff/schema.graphql so the contract is reviewable in pull requests.
 */

/**
 * Convert a string from a REST response into a GraphQL enum value, checking it is a
 * member. A downstream service sending a value this schema does not know is a contract
 * break, so it fails loudly here rather than as an obscure serialization error later.
 */
export function asEnum<E extends Record<string, string>>(
  enumObject: E,
  value: string,
  name: string,
): E[keyof E] {
  const members: string[] = Object.values(enumObject);
  if (!members.includes(value)) {
    throw new Error(`Unknown ${name} value from downstream: ${value}`);
  }
  return value as E[keyof E];
}

export enum DeviceType {
  WEB = 'WEB',
  MOBILE = 'MOBILE',
  SMART_TV = 'SMART_TV',
  STB = 'STB',
}
registerEnumType(DeviceType, {
  name: 'DeviceType',
  description: 'Client device class; drives the aggregation layer',
});

export enum TitleType {
  MOVIE = 'MOVIE',
  SERIES = 'SERIES',
  EPISODE = 'EPISODE',
}
registerEnumType(TitleType, { name: 'TitleType' });

export enum SynopsisLength {
  SHORT = 'SHORT',
  FULL = 'FULL',
}
registerEnumType(SynopsisLength, { name: 'SynopsisLength' });

export enum Plan {
  FREE = 'FREE',
  BASIC = 'BASIC',
  PREMIUM = 'PREMIUM',
}
registerEnumType(Plan, { name: 'Plan' });

export enum EntitlementReason {
  SUBSCRIPTION = 'SUBSCRIPTION',
  GRANT = 'GRANT',
  UPGRADE_REQUIRED = 'UPGRADE_REQUIRED',
  DEVICE_NOT_REGISTERED = 'DEVICE_NOT_REGISTERED',
  /** The entitlement service could not be reached: locked for now (fail closed). */
  UNAVAILABLE = 'UNAVAILABLE',
}
registerEnumType(EntitlementReason, {
  name: 'EntitlementReason',
  valuesMap: {
    UNAVAILABLE: {
      description:
        'Rights could not be checked right now (entitlement service down); try again later',
    },
  },
});

export enum PlaybackEventType {
  BUFFERING = 'BUFFERING',
  ERROR = 'ERROR',
  COMPLETE = 'COMPLETE',
  BITRATE_CHANGE = 'BITRATE_CHANGE',
}
registerEnumType(PlaybackEventType, { name: 'PlaybackEventType' });

@ObjectType()
export class Image {
  @Field() url: string;
  @Field(() => Int) width: number;
  @Field(() => Int) height: number;
}

@ObjectType()
export class CastMember {
  @Field() name: string;
  @Field() role: string;
}

@ObjectType()
export class Entitlement {
  @Field() entitled: boolean;
  @Field(() => EntitlementReason) reason: EntitlementReason;
}

/**
 * A title as the BFF hands it to resolvers. Fields that need more data
 * (poster sizes, episodes, entitlement) are resolved in TitleResolver.
 */
@ObjectType({ description: 'A movie, series or episode' })
export class Title {
  @Field(() => ID) id: string;
  @Field() slug: string;
  @Field(() => TitleType) type: TitleType;
  @Field() name: string;
  @Field(() => Int, { nullable: true }) releaseYear: number | null;
  @Field(() => Int, { nullable: true }) durationSec: number | null;
  @Field() maturityRating: string;
  @Field(() => [String]) genres: string[];
  @Field(() => [String]) moods: string[];
  @Field(() => [String]) languages: string[];
  @Field(() => [CastMember]) cast: CastMember[];
  @Field(() => Int, { nullable: true }) seasonNumber: number | null;
  @Field(() => Int, { nullable: true }) episodeNumber: number | null;

  // Raw values for field resolvers; not exposed directly.
  parentId: string | null;
  synopsisFull: string;
  synopsisShort: string;
  posterUrl: string | null;
  backdropUrl: string | null;
}

@ObjectType()
export class PageInfo {
  @Field() hasNextPage: boolean;
  @Field(() => String, { nullable: true }) endCursor: string | null;
}

@ObjectType()
export class TitleEdge {
  @Field() cursor: string;
  @Field(() => Title) node: Title;
}

@ObjectType({ description: 'Relay-style connection' })
export class TitleConnection {
  @Field(() => [TitleEdge]) edges: TitleEdge[];
  @Field(() => PageInfo) pageInfo: PageInfo;
  @Field(() => Int) totalCount: number;
}

@ObjectType({ description: 'A row of titles on the home page' })
export class Rail {
  @Field(() => ID) id: string;
  @Field() slug: string;
  @Field() name: string;

  titleIds: string[];
  device: DeviceType;
}

export enum MatchSource {
  TITLE = 'TITLE',
  VECTOR = 'VECTOR',
  KEYWORD = 'KEYWORD',
}
registerEnumType(MatchSource, {
  name: 'MatchSource',
  description:
    'How a search hit was found: by its name (TITLE), by meaning (VECTOR) or by words (KEYWORD)',
});

@ObjectType({ description: 'A semantic search result' })
export class SearchHit {
  @Field(() => Title) title: Title;
  @Field(() => Float, { description: 'Ranking score; only the order is meaningful' })
  score: number;
  @Field(() => [MatchSource]) matchedBy: MatchSource[];
  @Field({ description: 'Short reason this title fits the search' }) why: string;
}

@ObjectType()
export class SearchResult {
  @Field() query: string;
  @Field(() => Int) totalCount: number;
  @Field(() => [Title]) items: Title[];
}

@ObjectType()
export class User {
  @Field(() => ID) id: string;
  @Field() username: string;
  @Field(() => String, { nullable: true }) name: string | null;
  @Field(() => String, { nullable: true }) email: string | null;
  @Field(() => [String]) roles: string[];
  @Field(() => Plan) plan: Plan;
  @Field(() => Int) maxStreams: number;
  @Field(() => Int) maxDevices: number;
}

@ObjectType()
export class Device {
  @Field(() => ID) id: string;
  @Field(() => DeviceType) type: DeviceType;
  @Field() name: string;
  @Field() registeredAt: string;
  @Field() lastSeen: string;
}

@ObjectType()
export class WatchProgress {
  @Field(() => Title) title: Title;
  @Field(() => Int) positionSec: number;
  @Field(() => Int, { nullable: true }) durationSec: number | null;
  @Field(() => Float, { description: '0..1, for progress bars' }) progress: number;
  @Field() updatedAt: string;
}

@ObjectType()
export class PlaybackSession {
  @Field(() => ID) sessionId: string;
  @Field(() => ID) titleId: string;
  @Field() manifestUrl: string;
  @Field(() => Int) heartbeatIntervalSec: number;
  @Field() expiresAt: string;
  @Field(() => Int) resumePositionSec: number;
}

@ObjectType()
export class HeartbeatResult {
  @Field() expiresAt: string;
  @Field(() => Int) heartbeatIntervalSec: number;
}

const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

@InputType()
export class RegisterDeviceInput {
  @Field() @Matches(DEVICE_ID) deviceId: string;
  @Field(() => DeviceType) @IsEnum(DeviceType) type: DeviceType;
  @Field() @IsString() @Length(1, 60) name: string;
}

@InputType()
export class PlaybackProgressInput {
  @Field(() => ID) @IsUUID() titleId: string;
  @Field(() => Float) @IsNumber() @Min(0) @Max(86_400) positionSec: number;
  @Field(() => Float, { nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(86_400)
  durationSec?: number;
}

@InputType()
export class PlaybackEventInput {
  @Field(() => PlaybackEventType) @IsEnum(PlaybackEventType) type: PlaybackEventType;
  @Field(() => ID) @IsUUID() titleId: string;
  @Field(() => Float, { nullable: true }) @IsOptional() @IsNumber() @Min(0) positionSec?: number;
  @Field(() => Float, { nullable: true }) @IsOptional() @IsNumber() @Min(1) durationSec?: number;
  @Field(() => Int, { nullable: true }) @IsOptional() @IsInt() @Min(0) bitrateKbps?: number;
  @Field(() => Int, { nullable: true }) @IsOptional() @IsInt() @Min(0) bufferingMs?: number;
  @Field(() => String, { nullable: true })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  errorCode?: string;
}
