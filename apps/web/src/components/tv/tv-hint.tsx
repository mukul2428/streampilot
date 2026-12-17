import Link from 'next/link';

/** The remote's key map, along the bottom of the TV screens that use arrow keys. */
export function TvHint() {
  return (
    <footer className="pointer-events-none fixed inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black px-16 py-4 text-sm text-zinc-400">
      <span>Arrows move · Enter opens · Esc goes back</span>
      <Link href="/" className="pointer-events-auto hover:text-zinc-100" tabIndex={-1}>
        Leave TV mode
      </Link>
    </footer>
  );
}
