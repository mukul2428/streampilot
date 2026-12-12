import { type DeviceType } from './downstream/types';

/**
 * The aggregation layer's per-device rules: how big images are and how many
 * items a rail carries. A TV gets large artwork and fewer, bigger tiles; a phone
 * gets small images to save bandwidth; set-top boxes get the lightest payload.
 */
export interface DeviceProfile {
  poster: { width: number; height: number };
  backdrop: { width: number; height: number };
  /** Upper bound on rail items, whatever the client asks for. */
  maxRailItems: number;
}

export const DEVICE_PROFILES: Readonly<Record<DeviceType, DeviceProfile>> = {
  WEB: {
    poster: { width: 300, height: 450 },
    backdrop: { width: 1280, height: 720 },
    maxRailItems: 20,
  },
  MOBILE: {
    poster: { width: 200, height: 300 },
    backdrop: { width: 720, height: 405 },
    maxRailItems: 12,
  },
  SMART_TV: {
    poster: { width: 400, height: 600 },
    backdrop: { width: 1920, height: 1080 },
    maxRailItems: 15,
  },
  STB: {
    poster: { width: 240, height: 360 },
    backdrop: { width: 1280, height: 720 },
    maxRailItems: 10,
  },
};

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
