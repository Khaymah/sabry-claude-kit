import { useEffect, useRef, useState } from 'react';
import Search from 'lucide-react/dist/esm/icons/search.mjs';
import { cn } from '@/lib/utils';
import { FILTER_CONTROL } from './styles';

export interface SearchFilterProps {
  value: string;
  onChange: (next: string) => void;
  label: string;
  placeholder?: string;
  delay?: number;
  className?: string;
  onEnter?: (value: string) => void;
}

export function SearchFilter({ value, onChange, label, placeholder, delay = 350, className, onEnter }: SearchFilterProps) {
  const [draft, setDraft] = useState(value);
  const [emitted, setEmitted] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const committed = useRef(value);

  if (value !== emitted) {
    setEmitted(value);
    setDraft(value);
  }

  useEffect(() => {
    if (value === committed.current) return;
    committed.current = value;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, [value]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const commit = (next: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    committed.current = next;
    setEmitted(next);
    onChange(next);
  };

  return (
    <label className={cn('relative flex min-w-[140px] flex-[1_1_160px] items-center', className)}>
      <span className="sr-only">{label}</span>
      <Search className="pointer-events-none absolute start-2.5 size-4 text-muted-foreground" aria-hidden />
      <input
        type="search"
        value={draft}
        placeholder={placeholder}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => commit(next.trim()), delay);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          commit(draft.trim());
          onEnter?.(draft.trim());
        }}
        className={cn(FILTER_CONTROL, 'w-full ps-8 placeholder:text-muted-foreground')}
      />
    </label>
  );
}
