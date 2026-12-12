import type { ReactNode } from 'react';

/** A horizontally scrolling row of title cards. */
export function Rail({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-lg font-semibold">{title}</h2>
      <div className="no-scrollbar -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2">
        {children}
      </div>
    </section>
  );
}
