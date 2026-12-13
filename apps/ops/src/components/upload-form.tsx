'use client';

import { useRouter } from 'next/navigation';
import { useState, type SyntheticEvent } from 'react';
import { Button } from '@/components/ui/button';
import { startUploadAction } from '@/lib/workflow-actions';

type Phase =
  | { step: 'idle' }
  | { step: 'working'; message: string }
  | { step: 'done'; message: string }
  | { step: 'error'; message: string };

const input =
  'w-full rounded-md bg-zinc-900 px-3 py-2 text-sm ring-1 ring-zinc-800 focus:outline-none focus:ring-brand';

function text(data: FormData, key: string): string {
  const value = data.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Creates the draft title, then sends the file straight from the browser to S3 with the
 * pre-signed URL: the media never passes through our servers. S3 starts the approval.
 */
export function UploadForm() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ step: 'idle' });

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (!(file instanceof File) || file.size === 0) {
      setPhase({ step: 'error', message: 'Choose a video file.' });
      return;
    }
    setPhase({ step: 'working', message: 'Creating the draft title...' });
    const year = Number(data.get('releaseYear'));
    const ticket = await startUploadAction({
      type: data.get('type') === 'SERIES' ? 'SERIES' : 'MOVIE',
      name: text(data, 'name'),
      description: text(data, 'description'),
      ...(year ? { releaseYear: year } : {}),
      fileName: file.name,
      contentType: file.type || 'video/mp4',
      sizeBytes: file.size,
    });
    if (!ticket.ok) {
      setPhase({ step: 'error', message: ticket.error });
      return;
    }
    setPhase({ step: 'working', message: `Uploading ${file.name} to S3...` });
    const put = await fetch(ticket.value.uploadUrl, {
      method: ticket.value.method,
      headers: Object.fromEntries(ticket.value.headers.map((h) => [h.name, h.value])),
      body: file,
    }).catch(() => null);
    if (!put?.ok) {
      setPhase({ step: 'error', message: 'The upload to S3 failed. Try again.' });
      return;
    }
    form.reset();
    setPhase({
      step: 'done',
      message: 'Uploaded. The AI is drafting metadata; the title appears in Reviews shortly.',
    });
    router.refresh();
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-3 md:grid-cols-2">
      <label className="space-y-1 text-sm">
        <span className="text-zinc-400">Name</span>
        <input name="name" required maxLength={200} className={input} />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="space-y-1 text-sm">
          <span className="text-zinc-400">Type</span>
          <select name="type" className={input}>
            <option value="MOVIE">Movie</option>
            <option value="SERIES">Series</option>
          </select>
        </label>
        <label className="space-y-1 text-sm">
          <span className="text-zinc-400">Release year</span>
          <input name="releaseYear" type="number" min={1900} max={2100} className={input} />
        </label>
      </div>
      <label className="space-y-1 text-sm md:col-span-2">
        <span className="text-zinc-400">
          Brief (at least 20 characters; the AI writes the final synopsis from it)
        </span>
        <textarea
          name="description"
          required
          minLength={20}
          maxLength={4000}
          rows={3}
          className={input}
        />
      </label>
      <label className="space-y-1 text-sm md:col-span-2">
        <span className="text-zinc-400">Video file</span>
        <input name="file" type="file" accept="video/*" required className={input} />
      </label>
      <div className="flex items-center gap-3 md:col-span-2">
        <Button type="submit" disabled={phase.step === 'working'}>
          Upload
        </Button>
        {phase.step !== 'idle' && (
          <p
            role="status"
            className={phase.step === 'error' ? 'text-sm text-red-400' : 'text-sm text-zinc-400'}
          >
            {phase.message}
          </p>
        )}
      </div>
    </form>
  );
}
