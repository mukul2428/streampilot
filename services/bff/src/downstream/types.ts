/**
 * Shapes of the domain services' REST responses, as the BFF consumes them.
 * Each service publishes the full contract as OpenAPI at /docs.
 */

export type TitleType = 'MOVIE' | 'SERIES' | 'EPISODE';
export type DeviceType = 'WEB' | 'MOBILE' | 'SMART_TV' | 'STB';
export type Plan = 'FREE' | 'BASIC' | 'PREMIUM';
export type EntitlementReason =
  'SUBSCRIPTION' | 'GRANT' | 'UPGRADE_REQUIRED' | 'DEVICE_NOT_REGISTERED';

export interface CatalogTitle {
  id: string;
  slug: string;
  type: TitleType;
  parentId: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  name: string;
  synopsis: string;
  shortSynopsis: string;
  releaseYear: number | null;
  durationSec: number | null;
  maturityRating: string;
  languages: string[];
  genres: string[];
  moods: string[];
  tags: string[];
  cast: { name: string; role: string }[];
  posterUrl: string | null;
  backdropUrl: string | null;
  status: string;
  publishedAt: string | null;
}

export interface CatalogTitlePage {
  items: CatalogTitle[];
  nextCursor: string | null;
}

export interface CatalogSearchResult {
  items: CatalogTitle[];
  total: number;
}

export interface CatalogCollection {
  id: string;
  slug: string;
  name: string;
  sortOrder: number;
  titleIds: string[];
  deviceTargets: DeviceType[];
}

export interface EntitlementProfile {
  userId: string;
  plan: Plan;
  country: string;
  maxStreams: number;
  maxDevices: number;
  deviceCount: number;
}

export interface EntitlementCheck {
  plan: Plan;
  results: { titleId: string; entitled: boolean; reason: EntitlementReason }[];
}

export interface EntitlementDevice {
  deviceId: string;
  deviceType: DeviceType;
  name: string;
  registeredAt: string;
  lastSeen: string;
}

export interface PlaybackSession {
  sessionId: string;
  titleId: string;
  manifestUrl: string;
  heartbeatIntervalSec: number;
  expiresAt: string;
  resumePositionSec: number;
}

export interface PlaybackHeartbeat {
  expiresAt: string;
  heartbeatIntervalSec: number;
}

export type MatchSource = 'VECTOR' | 'KEYWORD';

export interface AiSearchResult {
  items: { titleId: string; score: number; matchedBy: MatchSource[]; why: string }[];
  model: string;
}

export interface AiSimilarResult {
  items: { titleId: string; score: number }[];
}

export interface PlaybackProgress {
  titleId: string;
  positionSec: number;
  durationSec?: number;
  completed: boolean;
  updatedAt: string;
}
