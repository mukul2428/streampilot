import { HttpStatus } from '@nestjs/common';
import { DomainError } from '@streampilot/nest-kit';
import { type TitleStatus } from '../generated/prisma/enums';

/**
 * Allowed status changes. The content-approval workflow (Phase 4) drives a title
 * DRAFT → ENRICHING → IN_REVIEW → PUBLISHED | REJECTED; editors can archive and restore.
 */
export const STATUS_TRANSITIONS: Readonly<Record<TitleStatus, readonly TitleStatus[]>> = {
  DRAFT: ['ENRICHING', 'IN_REVIEW', 'ARCHIVED'],
  ENRICHING: ['IN_REVIEW', 'DRAFT'],
  IN_REVIEW: ['PUBLISHED', 'REJECTED', 'DRAFT'],
  PUBLISHED: ['ARCHIVED'],
  REJECTED: ['DRAFT', 'ARCHIVED'],
  ARCHIVED: ['DRAFT'],
};

export function assertTransition(from: TitleStatus, to: TitleStatus): void {
  if (!STATUS_TRANSITIONS[from].includes(to)) {
    throw new DomainError(
      'INVALID_STATUS_TRANSITION',
      `A ${from} title cannot move to ${to}`,
      HttpStatus.CONFLICT,
      { from, to, allowed: STATUS_TRANSITIONS[from] },
    );
  }
}
