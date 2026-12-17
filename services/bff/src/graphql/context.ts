import { Logger, UnauthorizedException } from '@nestjs/common';
import { signInternalToken, type Principal } from '@streampilot/auth';
import { CircuitOpenError, isDependencyFailure } from '@streampilot/resilience';
import DataLoader from 'dataloader';
import { type Request } from 'express';
import { DEVICE_HEADER, deviceFromHeader } from '../devices';
import { type Downstream } from '../downstream/clients';
import { type CatalogTitle, type DeviceType } from '../downstream/types';
import { asEnum, Entitlement, EntitlementReason, Title, TitleType } from './models';

export function toTitle(source: CatalogTitle): Title {
  const title = new Title();
  Object.assign(title, {
    id: source.id,
    slug: source.slug,
    type: asEnum(TitleType, source.type, 'TitleType'),
    name: source.name,
    releaseYear: source.releaseYear,
    durationSec: source.durationSec,
    maturityRating: source.maturityRating,
    genres: source.genres,
    moods: source.moods,
    languages: source.languages,
    cast: source.cast,
    seasonNumber: source.seasonNumber,
    episodeNumber: source.episodeNumber,
    parentId: source.parentId,
    synopsisFull: source.synopsis,
    synopsisShort: source.shortSynopsis,
    posterUrl: source.posterUrl,
    backdropUrl: source.backdropUrl,
  });
  return title;
}

const logger = new Logger('RequestContext');

/** Catalog and entitlement batch endpoints accept up to 100 ids per call. */
const MAX_BATCH = 100;

export interface Loaders {
  /** Title by id; null when it does not exist or is not visible to this user. */
  title: DataLoader<string, Title | null>;
  /** Entitlement of the current user for a title. */
  entitlement: DataLoader<string, Entitlement>;
}

/**
 * Per-request state, created by Apollo for every operation. Loaders are built on
 * first use (after the auth guard has run), so a home page with 10 rails × 20
 * titles makes one batched catalog call and one batched entitlement call, not 400.
 */
export class RequestContext {
  private token?: Promise<string>;
  private builtLoaders?: Loaders;
  /** The client's device class (`x-device-type`, WEB if absent): the default for sizes and lengths. */
  readonly device: DeviceType;

  constructor(
    readonly req: Request & { principal?: Principal },
    private readonly deps: { downstream: Downstream; internalTokenSecret: string },
  ) {
    this.device = deviceFromHeader(req.headers[DEVICE_HEADER]);
  }

  get principal(): Principal {
    if (!this.req.principal) throw new UnauthorizedException('Not authenticated');
    return this.req.principal;
  }

  get downstream(): Downstream {
    return this.deps.downstream;
  }

  /** The user's internal token: signed once per request, sent on every downstream call. */
  internalToken(): Promise<string> {
    this.token ??= signInternalToken(this.principal, {
      secret: this.deps.internalTokenSecret,
      ttlSec: 60,
    });
    return this.token;
  }

  get loaders(): Loaders {
    this.builtLoaders ??= {
      title: new DataLoader<string, Title | null>((ids) => this.loadTitles(ids), {
        maxBatchSize: MAX_BATCH,
      }),
      entitlement: new DataLoader<string, Entitlement>((ids) => this.loadEntitlements(ids), {
        maxBatchSize: MAX_BATCH,
      }),
    };
    return this.builtLoaders;
  }

  private async loadTitles(ids: readonly string[]): Promise<(Title | null)[]> {
    const page = await this.downstream.titlesByIds(ids, await this.internalToken());
    const byId = new Map(page.items.map((item) => [item.id, toTitle(item)]));
    // DataLoader contract: results in the same order as the keys.
    return ids.map((id) => byId.get(id) ?? null);
  }

  /**
   * Entitlement of the user for each title. If the entitlement service is down (or its breaker
   * is open) the page still renders: every title is locked with reason UNAVAILABLE. That fails
   * closed, and playback checks rights again itself before it starts a session.
   */
  private async loadEntitlements(titleIds: readonly string[]): Promise<Entitlement[]> {
    let check: Awaited<ReturnType<Downstream['check']>>;
    try {
      check = await this.downstream.check(
        this.principal.userId,
        titleIds,
        await this.internalToken(),
      );
    } catch (error) {
      if (!(error instanceof CircuitOpenError) && !isDependencyFailure(error)) throw error;
      logger.warn({ err: error }, 'Entitlement unavailable; showing titles as locked');
      return titleIds.map(() => unavailableEntitlement());
    }
    const byId = new Map(check.results.map((result) => [result.titleId, result]));
    return titleIds.map((titleId) => {
      const result = byId.get(titleId);
      const entitlement = new Entitlement();
      entitlement.entitled = result?.entitled ?? false;
      entitlement.reason = asEnum(
        EntitlementReason,
        result?.reason ?? 'UPGRADE_REQUIRED',
        'EntitlementReason',
      );
      return entitlement;
    });
  }
}

function unavailableEntitlement(): Entitlement {
  const entitlement = new Entitlement();
  entitlement.entitled = false;
  entitlement.reason = EntitlementReason.UNAVAILABLE;
  return entitlement;
}
