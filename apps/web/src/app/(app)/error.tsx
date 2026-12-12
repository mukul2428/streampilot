'use client';

import { problemFrom } from '@/lib/errors';
import { Button } from '@/components/ui/button';

/** Shown when a page's data could not be loaded. */
export default function PageError({ error, reset }: { error: Error; reset: () => void }) {
  const problem = problemFrom(error);
  return (
    <div role="alert" className="mx-auto max-w-md space-y-4 py-20 text-center">
      <h1 className="text-2xl font-semibold">{problem.title}</h1>
      <p className="text-zinc-400">{problem.message}</p>
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
