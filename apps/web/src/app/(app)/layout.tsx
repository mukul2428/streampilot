import type { ReactNode } from 'react';
import { SiteHeader } from '@/components/site-header';

/** Pages for signed-in viewers (the proxy sends everyone else to /signin). */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-7xl px-4 py-8">{children}</main>
    </>
  );
}
