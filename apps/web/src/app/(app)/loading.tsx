/** Placeholder rails while a page's data loads. */
export default function Loading() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading">
      {[0, 1, 2].map((rail) => (
        <div key={rail} className="space-y-3">
          <div className="h-5 w-40 animate-pulse rounded bg-zinc-800" />
          <div className="flex gap-3 overflow-hidden">
            {[0, 1, 2, 3, 4, 5, 6].map((card) => (
              <div
                key={card}
                className="aspect-[2/3] w-36 shrink-0 animate-pulse rounded-md bg-zinc-800 sm:w-40"
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
