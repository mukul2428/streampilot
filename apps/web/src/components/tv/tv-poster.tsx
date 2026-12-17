import Image from 'next/image';
import type { TvTitleCard } from '@/lib/graphql';
import { cn } from '@/lib/utils';

/** A poster tile; the focused one grows and gets a ring (`focus` comes from real DOM focus). */
export function TvPoster({ title, className }: { title: TvTitleCard; className?: string }) {
  return (
    <div
      className={cn(
        'aspect-[2/3] w-44 shrink-0 overflow-hidden rounded-lg bg-zinc-800 ring-brand transition duration-150',
        'group-focus:scale-110 group-focus:ring-4 group-focus:shadow-2xl',
        className,
      )}
    >
      {title.poster ? (
        <Image
          src={title.poster.url}
          alt=""
          width={title.poster.width}
          height={title.poster.height}
          className="size-full object-cover"
        />
      ) : (
        <div className="flex size-full items-center justify-center p-3 text-center text-zinc-400">
          {title.name}
        </div>
      )}
    </div>
  );
}
