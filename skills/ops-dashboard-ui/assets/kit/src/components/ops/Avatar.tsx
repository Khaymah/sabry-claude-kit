import { cn } from '@/lib/utils';

export function Avatar({ name, photo, size = 'size-8' }: { name: string; photo?: string; size?: string }) {
  if (photo) return <img src={photo} alt="" className={cn('shrink-0 rounded-full object-cover', size)} />;
  return <span aria-hidden className={cn('flex shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-primary-text', size)}>{name.charAt(0)}</span>;
}
