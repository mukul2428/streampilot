import type { Metadata } from 'next';
import { Button } from '@/components/ui/button';
import { signInAction } from '@/lib/actions';
import { safeCallbackUrl } from '@/lib/utils';

export const metadata: Metadata = { title: 'Sign in' };

export default async function SignInPage(props: PageProps<'/signin'>) {
  const { callbackUrl } = await props.searchParams;

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-8 rounded-xl bg-zinc-900 p-8 ring-1 ring-zinc-800">
        <div className="space-y-2 text-center">
          <h1 className="text-3xl font-bold tracking-tight">
            Stream<span className="text-brand">Pilot</span> Ops
          </h1>
          <p className="text-zinc-400">For editors and admins.</p>
        </div>
        <form action={signInAction}>
          <input type="hidden" name="callbackUrl" value={safeCallbackUrl(callbackUrl)} />
          <Button type="submit" size="lg" className="w-full">
            Sign in
          </Button>
        </form>
        {process.env.NODE_ENV !== 'production' && (
          <p className="text-sm text-zinc-400">
            Local demo accounts (password = username): <code>editor</code>, <code>admin</code>.
          </p>
        )}
      </div>
    </main>
  );
}
