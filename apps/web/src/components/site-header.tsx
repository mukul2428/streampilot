import { LogOut, MonitorSmartphone, Search, Tv } from 'lucide-react';
import Link from 'next/link';
import { auth } from '@/auth';
import { signOutAction } from '@/lib/actions';
import { Button } from './ui/button';

export async function SiteHeader() {
  const session = await auth();
  const name = session?.user?.name ?? session?.user?.email ?? 'Viewer';

  return (
    <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-4 px-4">
        <Link href="/" className="text-lg font-bold tracking-tight">
          Stream<span className="text-brand">Pilot</span>
        </Link>
        <nav className="flex items-center gap-1 text-sm">
          <Link href="/" className="rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800">
            Home
          </Link>
          <Link
            href="/devices"
            className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
          >
            <MonitorSmartphone className="size-4" aria-hidden /> Devices
          </Link>
          <Link
            href="/tv"
            className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            title="The TV screens: arrow keys, Enter and Esc"
          >
            <Tv className="size-4" aria-hidden /> TV
          </Link>
        </nav>
        <form action="/search" className="ml-auto flex items-center" role="search">
          <label className="relative">
            <span className="sr-only">Search titles</span>
            <Search className="absolute top-2.5 left-2.5 size-4 text-zinc-500" aria-hidden />
            <input
              name="q"
              type="search"
              placeholder="Try “feel-good family movie”"
              maxLength={200}
              className="h-9 w-40 rounded-md bg-zinc-900 pr-3 pl-8 text-sm ring-1 ring-zinc-800 outline-none placeholder:text-zinc-500 focus:ring-brand sm:w-64"
            />
          </label>
        </form>
        <span className="hidden text-sm text-zinc-400 md:inline">{name}</span>
        <form action={signOutAction}>
          <Button variant="ghost" size="sm" type="submit" aria-label="Sign out">
            <LogOut className="size-4" aria-hidden />
          </Button>
        </form>
      </div>
    </header>
  );
}
