import type { Metadata as PageMetadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { BffError, bffQuery } from '@/lib/bff';
import { diffMetadata, displayValue, METADATA_FIELDS, RATINGS, type Metadata } from '@/lib/review';
import { cn } from '@/lib/utils';
import { decideReviewAction } from '@/lib/workflow-actions';

export const metadata: PageMetadata = { title: 'Review' };

interface ReviewData {
  review: {
    taskKey: string;
    revision: number;
    maxRevisions: number;
    current: Metadata & { name: string; type: string; status: string; releaseYear?: number | null };
    proposal?: Metadata | null;
    model?: string | null;
    promptVersion?: string | null;
    confidence?: number | null;
    moderationResult?: string | null;
    flags: { code: string; severity: string; message: string; field?: string | null }[];
    previousNotes?: string | null;
  };
}

const QUERY = `query Review($taskKey: ID!) {
  review(taskKey: $taskKey) {
    taskKey revision maxRevisions model promptVersion confidence moderationResult previousNotes
    current { name type status releaseYear synopsis shortSynopsis genres moods tags maturityRating }
    proposal { synopsis shortSynopsis genres moods tags maturityRating }
    flags { code severity message field }
  }
}`;

const field =
  'w-full rounded-md bg-zinc-900 px-3 py-2 text-sm ring-1 ring-zinc-800 focus:outline-none focus:ring-brand';

/**
 * One review: what the title says now, what the AI proposes (changed fields highlighted),
 * the moderation flags, and an editable copy of the proposal to approve.
 */
export default async function ReviewPage(props: PageProps<'/reviews/[taskKey]'>) {
  const { taskKey } = await props.params;
  const { error } = await props.searchParams;
  let review: ReviewData['review'];
  try {
    review = (await bffQuery<ReviewData>(QUERY, { taskKey })).review;
  } catch (e) {
    if (e instanceof BffError && e.code === 'REVIEW_NOT_FOUND') notFound();
    throw e;
  }
  const proposal = review.proposal ?? review.current;
  const canRequestChanges = review.revision < review.maxRevisions;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline gap-3">
        <Link href="/reviews" className="text-sm text-zinc-400 hover:underline">
          Reviews
        </Link>
        <h1 className="text-2xl font-semibold">{review.current.name}</h1>
        <span className="text-sm text-zinc-400">
          {review.current.type}
          {review.current.releaseYear ? `, ${review.current.releaseYear}` : ''} · round{' '}
          {review.revision + 1} of {review.maxRevisions + 1}
        </span>
      </div>

      {typeof error === 'string' && (
        <p role="alert" className="rounded-md bg-red-950 p-3 text-sm text-red-200">
          {error}
        </p>
      )}

      <section className="grid gap-4 md:grid-cols-3">
        <div className="rounded-lg bg-zinc-900 p-4 ring-1 ring-zinc-800">
          <p className="text-sm text-zinc-400">Moderation</p>
          <p
            className={cn(
              'mt-1 text-xl font-semibold',
              review.moderationResult === 'NEEDS_ATTENTION' ? 'text-amber-400' : 'text-emerald-400',
            )}
          >
            {review.moderationResult ?? 'Not run'}
          </p>
        </div>
        <div className="rounded-lg bg-zinc-900 p-4 ring-1 ring-zinc-800">
          <p className="text-sm text-zinc-400">AI confidence</p>
          <p className="mt-1 text-xl font-semibold">
            {typeof review.confidence !== 'number'
              ? '-'
              : `${Math.round(review.confidence * 100)}%`}
          </p>
          <p className="text-xs text-zinc-500">From the workflow&apos;s own checks</p>
        </div>
        <div className="rounded-lg bg-zinc-900 p-4 ring-1 ring-zinc-800">
          <p className="text-sm text-zinc-400">Model</p>
          <p className="mt-1 font-mono text-sm">{review.model ?? '-'}</p>
          <p className="font-mono text-xs text-zinc-500">{review.promptVersion}</p>
        </div>
      </section>

      {review.flags.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Flags</h2>
          <ul className="space-y-1 text-sm">
            {review.flags.map((flag, index) => (
              <li key={`${flag.code}-${index}`} className="rounded-md bg-zinc-900 p-2">
                <span className={flag.severity === 'HIGH' ? 'text-red-400' : 'text-amber-400'}>
                  {flag.severity}
                </span>{' '}
                <code>{flag.code}</code>: {flag.message}
              </li>
            ))}
          </ul>
        </section>
      )}

      {review.previousNotes && (
        <p className="rounded-md bg-zinc-900 p-3 text-sm">
          <span className="text-zinc-400">Notes from the last round: </span>
          {review.previousNotes}
        </p>
      )}

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Current vs AI proposal</h2>
        <table className="w-full text-sm">
          <tbody>
            {diffMetadata(review.current, review.proposal ?? null).map((row) => (
              <tr key={row.key} className="border-t border-zinc-800 align-top">
                <th className="w-40 py-2 text-left font-normal text-zinc-400">{row.label}</th>
                <td className="w-1/2 py-2 pr-4 text-zinc-500">{row.before || '-'}</td>
                <td className={cn('py-2', row.changed && 'bg-emerald-950/40 text-emerald-200')}>
                  {row.after || '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <form action={decideReviewAction} className="space-y-3">
        <h2 className="text-lg font-semibold">Edit and decide</h2>
        <input type="hidden" name="taskKey" value={review.taskKey} />
        {METADATA_FIELDS.map(({ key, label, list }) =>
          key === 'maturityRating' ? (
            <label key={key} className="block space-y-1 text-sm">
              <span className="text-zinc-400">{label}</span>
              <select name={key} defaultValue={proposal.maturityRating} className={field}>
                {RATINGS.map((rating) => (
                  <option key={rating}>{rating}</option>
                ))}
              </select>
            </label>
          ) : (
            <label key={key} className="block space-y-1 text-sm">
              <span className="text-zinc-400">
                {label}
                {list ? ' (comma-separated)' : ''}
              </span>
              <textarea
                name={key}
                defaultValue={displayValue(proposal[key])}
                rows={key === 'synopsis' ? 4 : 1}
                className={field}
              />
            </label>
          ),
        )}
        <label className="block space-y-1 text-sm">
          <span className="text-zinc-400">
            Notes (required to request changes; the AI reads them)
          </span>
          <textarea name="notes" rows={2} maxLength={4000} className={field} />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" name="decision" value="APPROVE">
            Approve and publish
          </Button>
          <Button
            type="submit"
            name="decision"
            value="REQUEST_CHANGES"
            variant="secondary"
            disabled={!canRequestChanges}
            title={canRequestChanges ? undefined : 'Already asked twice: approve or reject'}
          >
            Request changes
          </Button>
          <Button type="submit" name="decision" value="REJECT" variant="danger">
            Reject
          </Button>
        </div>
      </form>
    </div>
  );
}
