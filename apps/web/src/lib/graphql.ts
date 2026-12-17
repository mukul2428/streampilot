import { gql, type TypedDocumentNode } from '@apollo/client';

/*
 * Every query and mutation the web app sends to the BFF, typed by hand next to
 * the document (see services/bff/schema.graphql for the schema). The web app is a
 * WEB device, so it asks for WEB-sized artwork and WEB rails.
 */

export type TitleType = 'MOVIE' | 'SERIES' | 'EPISODE';
export type EntitlementReason =
  'SUBSCRIPTION' | 'GRANT' | 'UPGRADE_REQUIRED' | 'DEVICE_NOT_REGISTERED' | 'UNAVAILABLE';
export type Plan = 'FREE' | 'BASIC' | 'PREMIUM';
export type DeviceType = 'WEB' | 'MOBILE' | 'SMART_TV' | 'STB';
export type PlaybackEventType = 'BUFFERING' | 'ERROR' | 'COMPLETE' | 'BITRATE_CHANGE';

export interface Image {
  url: string;
  width: number;
  height: number;
}

export interface Entitlement {
  entitled: boolean;
  reason: EntitlementReason;
}

export interface TitleCard {
  id: string;
  slug: string;
  name: string;
  type: TitleType;
  releaseYear: number | null;
  poster: Image | null;
  entitlement: Entitlement;
}

const TITLE_CARD = gql`
  fragment TitleCard on Title {
    id
    slug
    name
    type
    releaseYear
    poster(device: WEB) {
      url
      width
      height
    }
    entitlement {
      entitled
      reason
    }
  }
`;

type NoVariables = Record<string, never>;

// ---- pages ---------------------------------------------------------------------

export interface HomePageData {
  continueWatching: { positionSec: number; progress: number; title: TitleCard }[];
  home: { id: string; slug: string; name: string; items: { edges: { node: TitleCard }[] } }[];
}

export const HOME_PAGE: TypedDocumentNode<HomePageData, NoVariables> = gql`
  query HomePage {
    continueWatching(first: 12) {
      positionSec
      progress
      title {
        ...TitleCard
      }
    }
    home(device: WEB) {
      id
      slug
      name
      items(first: 20) {
        edges {
          node {
            ...TitleCard
          }
        }
      }
    }
  }
  ${TITLE_CARD}
`;

export interface Episode {
  id: string;
  slug: string;
  name: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  durationSec: number | null;
  synopsis: string;
}

export interface TitleDetails extends TitleCard {
  synopsis: string;
  durationSec: number | null;
  maturityRating: string;
  genres: string[];
  languages: string[];
  cast: { name: string; role: string }[];
  backdrop: Image | null;
  seasons: number[];
  episodes: Episode[];
  series: { slug: string; name: string } | null;
  similar: TitleCard[];
}

export const TITLE_PAGE: TypedDocumentNode<{ title: TitleDetails | null }, { slug: string }> = gql`
  query TitlePage($slug: String!) {
    title(slug: $slug) {
      ...TitleCard
      synopsis
      durationSec
      maturityRating
      genres
      languages
      cast {
        name
        role
      }
      backdrop(device: WEB) {
        url
        width
        height
      }
      seasons
      episodes {
        id
        slug
        name
        seasonNumber
        episodeNumber
        durationSec
        synopsis(length: SHORT)
      }
      series {
        slug
        name
      }
      similar(limit: 12) {
        ...TitleCard
      }
    }
  }
  ${TITLE_CARD}
`;

export interface WatchTitle {
  id: string;
  slug: string;
  name: string;
  type: TitleType;
  seasonNumber: number | null;
  episodeNumber: number | null;
  series: { slug: string; name: string } | null;
}

export const WATCH_PAGE: TypedDocumentNode<{ title: WatchTitle | null }, { slug: string }> = gql`
  query WatchPage($slug: String!) {
    title(slug: $slug) {
      id
      slug
      name
      type
      seasonNumber
      episodeNumber
      series {
        slug
        name
      }
    }
  }
`;

export interface SearchPageData {
  search: { query: string; totalCount: number; items: TitleCard[] };
}

export const SEARCH_PAGE: TypedDocumentNode<SearchPageData, { query: string }> = gql`
  query SearchPage($query: String!) {
    search(query: $query, first: 40) {
      query
      totalCount
      items {
        ...TitleCard
      }
    }
  }
  ${TITLE_CARD}
`;

export interface SearchHit {
  score: number;
  matchedBy: ('TITLE' | 'VECTOR' | 'KEYWORD')[];
  why: string;
  title: TitleCard;
}

export const SEMANTIC_SEARCH_PAGE: TypedDocumentNode<
  { semanticSearch: SearchHit[] },
  { query: string }
> = gql`
  query SemanticSearchPage($query: String!) {
    semanticSearch(query: $query, first: 20) {
      score
      matchedBy
      why
      title {
        ...TitleCard
      }
    }
  }
  ${TITLE_CARD}
`;

export interface DeviceInfo {
  id: string;
  type: DeviceType;
  name: string;
  registeredAt: string;
  lastSeen: string;
}

export interface DevicesPageData {
  me: { username: string; plan: Plan; maxStreams: number; maxDevices: number };
  myDevices: DeviceInfo[];
}

export const DEVICES_PAGE: TypedDocumentNode<DevicesPageData, NoVariables> = gql`
  query DevicesPage {
    me {
      username
      plan
      maxStreams
      maxDevices
    }
    myDevices {
      id
      type
      name
      registeredAt
      lastSeen
    }
  }
`;

// ---- playback and devices --------------------------------------------------------

export interface PlaybackSessionInfo {
  sessionId: string;
  manifestUrl: string;
  resumePositionSec: number;
  heartbeatIntervalSec: number;
}

export const START_PLAYBACK: TypedDocumentNode<
  { startPlayback: PlaybackSessionInfo },
  { titleId: string; deviceId: string }
> = gql`
  mutation StartPlayback($titleId: ID!, $deviceId: ID!) {
    startPlayback(titleId: $titleId, deviceId: $deviceId) {
      sessionId
      manifestUrl
      resumePositionSec
      heartbeatIntervalSec
    }
  }
`;

export interface PlaybackProgressInput {
  titleId: string;
  positionSec: number;
  durationSec?: number;
}

export const PLAYBACK_HEARTBEAT: TypedDocumentNode<
  { playbackHeartbeat: { expiresAt: string } },
  { sessionId: string; input: PlaybackProgressInput }
> = gql`
  mutation PlaybackHeartbeat($sessionId: ID!, $input: PlaybackProgressInput!) {
    playbackHeartbeat(sessionId: $sessionId, input: $input) {
      expiresAt
    }
  }
`;

export interface PlaybackEventInput {
  type: PlaybackEventType;
  titleId: string;
  positionSec?: number;
  durationSec?: number;
  bitrateKbps?: number;
  bufferingMs?: number;
  errorCode?: string;
}

export const REPORT_PLAYBACK_EVENT: TypedDocumentNode<
  { reportPlaybackEvent: boolean },
  { sessionId: string; input: PlaybackEventInput }
> = gql`
  mutation ReportPlaybackEvent($sessionId: ID!, $input: PlaybackEventInput!) {
    reportPlaybackEvent(sessionId: $sessionId, input: $input)
  }
`;

/** Also sent with navigator.sendBeacon when the tab closes, so it is exported as text too. */
export const STOP_PLAYBACK_SOURCE = `
  mutation StopPlayback($sessionId: ID!, $input: PlaybackProgressInput) {
    stopPlayback(sessionId: $sessionId, input: $input)
  }
`;

export const STOP_PLAYBACK: TypedDocumentNode<
  { stopPlayback: boolean },
  { sessionId: string; input?: PlaybackProgressInput }
> = gql(STOP_PLAYBACK_SOURCE);

export const REGISTER_DEVICE: TypedDocumentNode<
  { registerDevice: { id: string } },
  { input: { deviceId: string; type: DeviceType; name: string } }
> = gql`
  mutation RegisterDevice($input: RegisterDeviceInput!) {
    registerDevice(input: $input) {
      id
    }
  }
`;

export const REMOVE_DEVICE: TypedDocumentNode<{ removeDevice: boolean }, { deviceId: string }> =
  gql`
    mutation RemoveDevice($deviceId: ID!) {
      removeDevice(deviceId: $deviceId)
    }
  `;

// ---- TV screens (/tv) -------------------------------------------------------------
// Sent with `x-device-type: SMART_TV`, so `poster`, `backdrop` and `synopsis` need no
// arguments: the BFF picks TV sizes and the short synopsis (the aggregation layer).

export interface TvTitleCard {
  id: string;
  slug: string;
  name: string;
  type: TitleType;
  releaseYear: number | null;
  maturityRating: string;
  synopsis: string;
  poster: Image | null;
  backdrop: Image | null;
  entitlement: Entitlement;
}

const TV_TITLE_CARD = gql`
  fragment TvTitleCard on Title {
    id
    slug
    name
    type
    releaseYear
    maturityRating
    synopsis
    poster {
      url
      width
      height
    }
    backdrop {
      url
      width
      height
    }
    entitlement {
      entitled
      reason
    }
  }
`;

export interface TvRail {
  id: string;
  name: string;
  items: { edges: { node: TvTitleCard }[] };
}

export const TV_HOME: TypedDocumentNode<{ home: TvRail[] }, NoVariables> = gql`
  query TvHome {
    home(device: SMART_TV) {
      id
      name
      items(first: 15) {
        edges {
          node {
            ...TvTitleCard
          }
        }
      }
    }
  }
  ${TV_TITLE_CARD}
`;

export interface TvTitleDetails extends TvTitleCard {
  fullSynopsis: string;
  durationSec: number | null;
  genres: string[];
  episodes: {
    id: string;
    slug: string;
    name: string;
    seasonNumber: number | null;
    episodeNumber: number | null;
  }[];
  similar: TvTitleCard[];
}

export const TV_TITLE: TypedDocumentNode<{ title: TvTitleDetails | null }, { slug: string }> = gql`
  query TvTitle($slug: String!) {
    title(slug: $slug) {
      ...TvTitleCard
      fullSynopsis: synopsis(length: FULL)
      durationSec
      genres
      episodes {
        id
        slug
        name
        seasonNumber
        episodeNumber
      }
      similar(limit: 10) {
        ...TvTitleCard
      }
    }
  }
  ${TV_TITLE_CARD}
`;
