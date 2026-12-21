import { cn } from '@/lib/utils';

export const FIELD_CLASS =
  'h-11 w-full rounded-xl border border-input bg-muted px-3 md:h-10 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-60';

export const TEXTAREA_CLASS = cn(FIELD_CLASS, 'h-auto min-h-24 py-2.5 leading-relaxed');
