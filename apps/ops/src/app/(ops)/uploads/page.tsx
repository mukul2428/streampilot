import type { Metadata } from 'next';
import { UploadForm } from '@/components/upload-form';
import { bffQuery } from '@/lib/bff';
import { STATUS_LABELS } from '@/lib/review';

export const metadata: Metadata = { title: 'Uploads' };

interface PipelineData {
  pipelineTitles: { id: string; name: string; type: string; status: string; updatedAt?: string }[];
}

/** Upload a new title and follow it through content approval. */
export default async function UploadsPage() {
  const { pipelineTitles } = await bffQuery<PipelineData>(
    '{ pipelineTitles(first: 30) { id name type status updatedAt } }',
  );
  return (
    <div className="space-y-8">
      <section className="space-y-4">
        <h1 className="text-2xl font-semibold">Upload a title</h1>
        <div className="rounded-lg bg-zinc-950 p-4 ring-1 ring-zinc-800">
          <UploadForm />
        </div>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">In the pipeline</h2>
        {pipelineTitles.length === 0 ? (
          <p className="text-sm text-zinc-400">Nothing in progress.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-zinc-400">
              <tr>
                <th className="py-2">Title</th>
                <th>Type</th>
                <th>Status</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {pipelineTitles.map((title) => (
                <tr key={title.id} className="border-t border-zinc-800">
                  <td className="py-2">{title.name}</td>
                  <td className="text-zinc-400">{title.type}</td>
                  <td>{STATUS_LABELS[title.status] ?? title.status}</td>
                  <td className="text-zinc-400">
                    {title.updatedAt ? new Date(title.updatedAt).toLocaleString('en-GB') : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
