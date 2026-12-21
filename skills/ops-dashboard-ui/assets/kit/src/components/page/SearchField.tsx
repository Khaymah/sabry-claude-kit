import type { InputHTMLAttributes } from 'react';
import Search from 'lucide-react/dist/esm/icons/search.mjs';
import { cn } from '@/lib/utils';

export interface SearchFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  label: string;
  wrapperClassName?: string;
}

export function SearchField({ label, wrapperClassName, className, ...rest }: SearchFieldProps) {
  return (
    <label className={cn('relative flex items-center', wrapperClassName)}>
      <span className="sr-only">{label}</span>
      <Search className="pointer-events-none absolute start-3.5 size-[18px] text-muted-foreground" aria-hidden />
      <input
        type="search"
        className={cn(
          'h-11 w-full rounded-xl border border-input bg-muted ps-[38px] pe-3 md:h-10 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30',
          className,
        )}
        {...rest}
      />
    </label>
  );
}
