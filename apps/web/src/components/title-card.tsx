import { Lock } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import type { TitleCard as TitleCardData } from '@/lib/graphql';
import { Badge } from './ui/badge';

interface TitleCardProps {
  title: TitleCardData;
  /** Defaults to the title page. */
  href?: string;
  /** 0..1: shows a progress bar (continue watching). */
  progress?: number;
}

export function TitleCard({ title, href, progress }: TitleCardProps) {
  const { poster, entitlement } = title;
  return (
    <Link
      href={href ?? `/title/${title.slug}`}
      className="group block w-36 shrink-0 snap-start sm:w-40"
      aria-label={title.name}
    >
      <div className="relative aspect-[2/3] overflow-hidden rounded-md bg-zinc-800 ring-brand transition group-hover:ring-2 group-focus-visible:ring-2">
        {poster ? (
          <Image
            src={poster.url}
            alt=""
            width={poster.width}
            height={poster.height}
            className="size-full object-cover transition group-hover:scale-105"
          />
        ) : (
          <div className="flex size-full items-center justify-center p-2 text-center text-sm text-zinc-400">
            {title.name}
          </div>
        )}
        <div className="absolute top-2 left-2 flex gap-1">
          {!entitlement.entitled && (
            <Badge
              variant="locked"
              title={
                entitlement.reason === 'UNAVAILABLE'
                  ? "Can't check your plan right now"
                  : 'Not in your plan'
              }
            >
              <Lock className="size-3" aria-hidden />
            </Badge>
          )}
          {entitlement.reason === 'GRANT' && <Badge variant="brand">Free</Badge>}
        </div>
        {progress !== undefined && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-zinc-700">
            <div className="h-full bg-brand" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </div>
      <p className="mt-2 truncate text-sm text-zinc-300 group-hover:text-zinc-100">{title.name}</p>
    </Link>
  );
}
