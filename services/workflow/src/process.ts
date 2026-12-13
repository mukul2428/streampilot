/**
 * Names shared with bpmn/content-approval.bpmn. Change them in both places.
 */
export const PROCESS_ID = 'content-approval';
export const BPMN_FILE = 'content-approval.bpmn';

export const MESSAGES = {
  uploaded: 'TitleUploaded',
  enriched: 'TitleEnriched',
  moderated: 'TitleModerated',
} as const;

export const JOB_TYPES = {
  status: 'title-status',
  enrich: 'ai-enrich',
  moderate: 'ai-moderate',
  publish: 'publish-title',
  escalate: 'escalate-review',
} as const;

export const REVIEW_TASK_ID = 'human-review';
export const REVIEW_GROUP = 'editors';

/** The AI is asked at most this many times per round before the job raises an incident. */
export const MAX_AI_REQUESTS = 3;
/** Rounds of REQUEST_CHANGES before the editor must approve or reject. */
export const MAX_REVISIONS = 2;

export const DECISIONS = ['APPROVE', 'REQUEST_CHANGES', 'REJECT'] as const;
export type Decision = (typeof DECISIONS)[number];

export interface Proposal {
  synopsis: string;
  shortSynopsis: string;
  genres: string[];
  moods: string[];
  tags: string[];
  maturityRating: string;
}

export interface ModerationFlag {
  code: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  message: string;
  field?: string;
}

/** Process variables, as the workers and the review API read them. */
export interface ProcessVariables {
  titleId: string;
  uploadedBy: string;
  objectKey: string;
  revision: number;
  /** Requests sent to the AI in this round (a timeout asks again); reset on each revision. */
  enrichRequests: number;
  moderateRequests: number;
  reviewTimeout: string;
  aiResponseTimeout: string;
  enrichJobId?: string;
  moderateJobId?: string;
  proposal?: Proposal;
  enrichment?: { model: string; promptVersion: string; confidence: number };
  moderationResult?: 'OK' | 'NEEDS_ATTENTION' | 'BLOCKED';
  moderationFlags?: ModerationFlag[];
  moderation?: { model: string; promptVersion: string };
  decision?: Decision;
  reviewedBy?: string;
  reviewedByName?: string;
  reviewerNotes?: string | null;
  metadata?: Partial<Proposal>;
}
