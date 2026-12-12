import type { Metadata } from 'next';
import { Button } from '@/components/ui/button';
import { signInAction } from '@/lib/actions';
import { safeCallbackUrl } from '@/lib/utils';

export const metadata: Metadata = { title: 'Sign in' };

/** Seeded Keycloak users for local development (password = username). */
const DEMO_USERS = [
  { username: 'viewer', plan: 'BASIC: 2 streams' },
  { username: 'editor', plan: 'PREMIUM: 4 streams' },
  { username: 'free', plan: 'FREE: 8 promo titles, 1 stream' },
];

export default async function SignInPage(props: PageProps<'/signin'>) {
  const { callbackUrl } = await props.searchParams;

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-8 rounded-xl bg-zinc-900 p-8 ring-1 ring-zinc-800">
        <div className="space-y-2 text-center">
          <h1 className="text-3xl font-bold tracking-tight">
            Stream<span className="text-brand">Pilot</span>
          </h1>
          <p className="text-zinc-400">Movies and series, on every screen.</p>
        </div>
        <form action={signInAction}>
          <input type="hidden" name="callbackUrl" value={safeCallbackUrl(callbackUrl)} />
          <Button type="submit" size="lg" className="w-full">
            Sign in
          </Button>
        </form>
        {process.env.NODE_ENV !== 'production' && (
          <div className="space-y-2 text-sm">
            <p className="text-zinc-400">Local demo accounts (password = username):</p>
            <ul className="space-y-1">
              {DEMO_USERS.map((user) => (
                <li key={user.username} className="flex justify-between text-zinc-300">
                  <code>{user.username}</code>
                  <span className="text-zinc-500">{user.plan}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </main>
  );
}
