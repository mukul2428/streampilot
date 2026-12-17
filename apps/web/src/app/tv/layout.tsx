import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = { title: { default: 'TV', template: '%s · StreamPilot TV' } };

// Every TV page is per user (plan, entitlement): render on request, never at build time.
export const dynamic = 'force-dynamic';

/**
 * The TV screens: full screen, dark, driven by arrow keys (a remote's D-pad), Enter and
 * Back. The pages ask the BFF as a SMART_TV, so they show what the aggregation layer sends
 * a television.
 */
export default function TvLayout({ children }: { children: ReactNode }) {
  return <div className="min-h-screen bg-black text-zinc-100">{children}</div>;
}
