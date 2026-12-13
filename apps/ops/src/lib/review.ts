/** Helpers for the review screen. Pure, so they are unit tested. */

export interface Metadata {
  synopsis: string;
  shortSynopsis: string;
  genres: string[];
  moods: string[];
  tags: string[];
  maturityRating: string;
}

export const METADATA_FIELDS: { key: keyof Metadata; label: string; list: boolean }[] = [
  { key: 'synopsis', label: 'Synopsis', list: false },
  { key: 'shortSynopsis', label: 'Short synopsis', list: false },
  { key: 'genres', label: 'Genres', list: true },
  { key: 'moods', label: 'Moods', list: true },
  { key: 'tags', label: 'Tags', list: true },
  { key: 'maturityRating', label: 'Maturity rating', list: false },
];

export const RATINGS = ['U', 'UA7', 'UA13', 'UA16', 'A'] as const;
export const DECISIONS = ['APPROVE', 'REQUEST_CHANGES', 'REJECT'] as const;
export type Decision = (typeof DECISIONS)[number];

/** "Thriller, crime,, " → ["Thriller", "crime"] (duplicates dropped, case kept). */
export function parseList(text: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const raw of text.split(',')) {
    const item = raw.trim();
    if (item && !seen.has(item.toLowerCase())) {
      seen.add(item.toLowerCase());
      items.push(item);
    }
  }
  return items;
}

export function displayValue(value: string | string[]): string {
  return Array.isArray(value) ? value.join(', ') : value;
}

export interface FieldDiff {
  key: keyof Metadata;
  label: string;
  before: string;
  after: string;
  changed: boolean;
}

/** The title as it is now next to what the AI proposes, field by field. */
export function diffMetadata(current: Metadata, proposal: Metadata | null): FieldDiff[] {
  return METADATA_FIELDS.map(({ key, label }) => {
    const before = displayValue(current[key]);
    const after = proposal ? displayValue(proposal[key]) : before;
    return { key, label, before, after, changed: before !== after };
  });
}

export interface DecisionInput {
  taskKey: string;
  decision: Decision;
  notes?: string;
  metadata?: Metadata;
}

/** Read the review form. The metadata (the editor's final values) only matters for APPROVE. */
export function decisionFromForm(form: FormData): DecisionInput {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  const decision = text('decision');
  if (!(DECISIONS as readonly string[]).includes(decision)) {
    throw new Error(`Unknown decision: ${decision}`);
  }
  const notes = text('notes');
  const input: DecisionInput = {
    taskKey: text('taskKey'),
    decision: decision as Decision,
    ...(notes ? { notes } : {}),
  };
  if (decision === 'APPROVE') {
    input.metadata = {
      synopsis: text('synopsis'),
      shortSynopsis: text('shortSynopsis'),
      genres: parseList(text('genres')),
      moods: parseList(text('moods')),
      tags: parseList(text('tags')),
      maturityRating: text('maturityRating'),
    };
  }
  return input;
}

export const STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Waiting for upload',
  ENRICHING: 'AI enriching',
  IN_REVIEW: 'In review',
  PUBLISHED: 'Published',
  REJECTED: 'Rejected',
};
