import type { Metadata } from 'next';
import Link from 'next/link';
import { bffQuery } from '@/lib/bff';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Reviews' };

interface QueueData {
  reviewQueue: {
    taskKey: string;
    titleName: string;
    createdAt: string;
    revision: number;
    moderationResult?: string | null;
    flagCount: number;
    highestSeverity?: string | null;
  }[];
}

const DECIDED: Record<string, string> = {
  APPROVE: 'Approved: the title is being published.',
  REQUEST_CHANGES: 'Changes requested: the AI is drafting a new proposal.',
  REJECT: 'Rejected.',
};

/** The editors' queue: titles the AI enriched and moderated, waiting for a decision. */
export default async function ReviewsPage(props: PageProps<'/reviews'>) {
  const { decided } = await props.searchParams;
  const { reviewQueue } = await bffQuery<QueueData>(
    '{ reviewQueue { taskKey titleName createdAt revision moderationResult flagCount highestSeverity } }',
  );
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Reviews</h1>
      {typeof decided === 'string' && DECIDED[decided] && (
        <p role="status" className="rounded-md bg-zinc-900 p-3 text-sm text-zinc-300">
          {DECIDED[decided]}
        </p>
      )}
      {reviewQueue.length === 0 ? (
        <p className="text-sm text-zinc-400">No titles are waiting for review.</p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-zinc-400">
            <tr>
              <th className="py-2">Title</th>
              <th>Moderation</th>
              <th>Flags</th>
              <th>Round</th>
              <th>Waiting since</th>
            </tr>
          </thead>
          <tbody>
            {reviewQueue.map((item) => (
              <tr key={item.taskKey} className="border-t border-zinc-800">
                <td className="py-2">
                  <Link href={`/reviews/${item.taskKey}`} className="text-brand hover:underline">
                    {item.titleName}
                  </Link>
                </td>
                <td
                  className={cn(
                    item.moderationResult === 'NEEDS_ATTENTION'
                      ? 'text-amber-400'
                      : 'text-zinc-300',
                  )}
                >
                  {item.moderationResult ?? '-'}
                </td>
                <td>
                  {item.flagCount}
                  {item.highestSeverity ? ` (${item.highestSeverity})` : ''}
                </td>
                <td>{item.revision + 1}</td>
                <td className="text-zinc-400">
                  {new Date(item.createdAt).toLocaleString('en-GB')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
