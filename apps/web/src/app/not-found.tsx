import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';

export default function NotFound() {
  return (
    <main className="mx-auto max-w-md space-y-4 py-24 text-center">
      <h1 className="text-2xl font-semibold">Not found</h1>
      <p className="text-zinc-400">This title does not exist or is not available yet.</p>
      <Link href="/" className={buttonVariants()}>
        Go home
      </Link>
    </main>
  );
}
