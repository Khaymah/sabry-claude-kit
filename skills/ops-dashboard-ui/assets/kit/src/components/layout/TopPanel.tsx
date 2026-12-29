import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface TopPanelProps {
  label: string;
  trigger: ReactNode;
  className?: string;
  children: (close: () => void) => ReactNode;
}

export function TopPanel({ label, trigger, className, children }: TopPanelProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const box = panel.current!;
    const rect = box.getBoundingClientRect();
    const shift = rect.left < 8 ? 8 - rect.left : rect.right > window.innerWidth - 8 ? window.innerWidth - 8 - rect.right : 0;
    box.style.transform = `translateX(${shift}px)`;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <div ref={root} className="relative shrink-0">
      <button ref={button} type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)} className={cn('relative flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-lg text-muted-foreground hover:bg-accent hover:text-strong max-md:h-11 max-md:min-w-11', className)}>{trigger}</button>
      {open ? <div ref={panel} role="dialog" aria-label={label} className="popup absolute end-0 top-full z-50 mt-1 flex max-h-[70dvh] w-[min(320px,calc(100vw-1rem))] flex-col gap-2 overflow-y-auto rounded-xl border border-input bg-popover p-2.5 text-start shadow-xl">{children(() => setOpen(false))}</div> : null}
    </div>
  );
}
