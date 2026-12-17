import { type DeviceType } from './downstream/types';

/**
 * The aggregation layer's per-device rules. A TV gets large artwork and fewer rails of bigger
 * tiles; a phone gets small images to save bandwidth; a set-top box (small memory, slow CPU)
 * gets the lightest payload: fewest rails, items and neighbours, and the short synopsis.
 */
export interface DeviceProfile {
  poster: { width: number; height: number };
  backdrop: { width: number; height: number };
  /** Upper bound on home rails, in the catalog's order. */
  maxRails: number;
  /** Upper bound on rail items, whatever the client asks for. */
  maxRailItems: number;
  /** Upper bound on "More like this" titles. */
  maxSimilar: number;
  /** The synopsis a client gets when it does not ask for a length. */
  synopsis: 'SHORT' | 'FULL';
}

export const DEVICE_PROFILES: Readonly<Record<DeviceType, DeviceProfile>> = {
  WEB: {
    poster: { width: 300, height: 450 },
    backdrop: { width: 1280, height: 720 },
    maxRails: 10,
    maxRailItems: 20,
    maxSimilar: 12,
    synopsis: 'FULL',
  },
  MOBILE: {
    poster: { width: 200, height: 300 },
    backdrop: { width: 720, height: 405 },
    maxRails: 8,
    maxRailItems: 12,
    maxSimilar: 8,
    synopsis: 'SHORT',
  },
  SMART_TV: {
    poster: { width: 400, height: 600 },
    backdrop: { width: 1920, height: 1080 },
    maxRails: 6,
    maxRailItems: 15,
    maxSimilar: 10,
    synopsis: 'SHORT',
  },
  STB: {
    poster: { width: 240, height: 360 },
    backdrop: { width: 1280, height: 720 },
    maxRails: 4,
    maxRailItems: 10,
    maxSimilar: 6,
    synopsis: 'SHORT',
  },
};

/**
 * The header a client names its device class with, once per request. Fields that take a
 * `device` or `length` argument fall back to it when the argument is left out.
 */
export const DEVICE_HEADER = 'x-device-type';

const DEVICE_TYPES = Object.keys(DEVICE_PROFILES) as DeviceType[];

/** The device class a request names, or WEB when it names none (or an unknown one). */
export function deviceFromHeader(value: string | string[] | undefined): DeviceType {
  const name = (Array.isArray(value) ? value[0] : value)?.trim().toUpperCase();
  return DEVICE_TYPES.find((device) => device === name) ?? 'WEB';
}

/** The largest rail page any device gets; bounds the cost estimate of `items(first:)`. */
export const MAX_RAIL_ITEMS = Math.max(
  ...Object.values(DEVICE_PROFILES).map((profile) => profile.maxRailItems),
);

/**
 * Ask the image host for a specific size. Seeded artwork comes from picsum.photos,
 * which takes the size in the path (/seed/<id>/<w>/<h>); other URLs get `?w=&h=`,
 * the convention of image CDNs such as CloudFront with a resize function (Phase 6).
 */
export function sizedImageUrl(url: string, width: number, height: number): string {
  const parsed = new URL(url);
  if (parsed.hostname === 'picsum.photos') {
    parsed.pathname = parsed.pathname.replace(/\/\d+\/\d+$/, `/${width}/${height}`);
    return parsed.toString();
  }
  parsed.searchParams.set('w', String(width));
  parsed.searchParams.set('h', String(height));
  return parsed.toString();
}
