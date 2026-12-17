'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { isBackKey } from '@/lib/tv-focus';

/** The remote's Back key (Escape, Backspace) goes to `href`. */
export function TvBackKey({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Escape also leaves full screen video: let the browser do that first.
      if (isBackKey(event.key) && document.fullscreenElement === null) router.push(href);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [href, router]);
  return null;
}
