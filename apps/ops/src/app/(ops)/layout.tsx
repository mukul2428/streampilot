import { Activity, Bot, ClipboardCheck, Gauge, LogOut, Upload } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { signOutAction } from '@/lib/actions';
import { canUseOps } from '@/lib/roles';
import { getSessionInfo } from '@/lib/session';

/** The ops shell: navigation, and a clear message for users without an ops role. */
export default async function OpsLayout({ children }: { children: ReactNode }) {
  const session = await getSessionInfo();
  const allowed = session !== null && canUseOps(session.roles);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-4 px-4">
          <Link href="/" className="font-bold tracking-tight">
            Stream<span className="text-brand">Pilot</span> Ops
          </Link>
          <nav className="flex items-center gap-1 text-sm">
            <Link
              href="/uploads"
              className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Upload className="size-4" aria-hidden /> Uploads
            </Link>
            <Link
              href="/reviews"
              className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            >
              <ClipboardCheck className="size-4" aria-hidden /> Reviews
            </Link>
            <Link
              href="/analytics"
              className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Activity className="size-4" aria-hidden /> Analytics
            </Link>
            <Link
              href="/copilot"
              className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Bot className="size-4" aria-hidden /> Copilot
            </Link>
            <Link
              href="/usage"
              className="flex items-center gap-1 rounded-md px-3 py-2 text-zinc-300 hover:bg-zinc-800"
            >
              <Gauge className="size-4" aria-hidden /> AI usage
            </Link>
          </nav>
          <span className="ml-auto text-sm text-zinc-400">
            {session?.username} {session ? `(${session.roles.join(', ')})` : ''}
          </span>
          <form action={signOutAction}>
            <Button variant="ghost" size="sm" type="submit" aria-label="Sign out">
              <LogOut className="size-4" aria-hidden />
            </Button>
          </form>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 py-6">
        {allowed ? (
          children
        ) : (
          <div className="m-auto max-w-md space-y-2 text-center">
            <h1 className="text-xl font-semibold">Editors and admins only</h1>
            <p className="text-zinc-400">
              Your account does not have an ops role. Sign in as <code>editor</code> or{' '}
              <code>admin</code>.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
