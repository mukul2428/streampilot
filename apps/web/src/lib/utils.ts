import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Join class names, letting later Tailwind classes override earlier ones (shadcn/ui's `cn`). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatDuration(totalSec: number | null): string | null {
  if (totalSec === null || totalSec <= 0) return null;
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.round((totalSec % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export type SearchMode = 'semantic' | 'keyword';

/** Semantic search takes up to 200 characters; keyword search (the catalog) up to 100. */
const MAX_QUERY_LENGTH: Record<SearchMode, number> = { semantic: 200, keyword: 100 };

/** Reads /search?q=…&mode=keyword. Semantic (search by meaning) is the default. */
export function parseSearchParams(q: unknown, mode: unknown): { query: string; mode: SearchMode } {
  const searchMode: SearchMode = mode === 'keyword' ? 'keyword' : 'semantic';
  const text = typeof q === 'string' ? q : '';
  return { query: text.trim().slice(0, MAX_QUERY_LENGTH[searchMode]).trim(), mode: searchMode };
}

/** Only same-site paths are allowed after sign-in (no open redirects). */
export function safeCallbackUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.startsWith('/\\') || value.startsWith('/signin')) return '/';
  return value;
}
