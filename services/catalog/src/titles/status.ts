import { HttpStatus } from '@nestjs/common';
import { DomainError } from '@streampilot/nest-kit';
import { type TitleStatus } from '../generated/prisma/enums';

/**
 * Allowed status changes. The content-approval workflow drives a title
 * DRAFT → ENRICHING → IN_REVIEW → PUBLISHED | REJECTED. A reviewer's "request changes"
 * sends it back to ENRICHING, and moderation can reject it while enriching. Editors can
 * archive and restore.
 */
export const STATUS_TRANSITIONS: Readonly<Record<TitleStatus, readonly TitleStatus[]>> = {
  DRAFT: ['ENRICHING', 'IN_REVIEW', 'ARCHIVED'],
  ENRICHING: ['IN_REVIEW', 'REJECTED', 'DRAFT'],
  IN_REVIEW: ['PUBLISHED', 'REJECTED', 'ENRICHING', 'DRAFT'],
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
