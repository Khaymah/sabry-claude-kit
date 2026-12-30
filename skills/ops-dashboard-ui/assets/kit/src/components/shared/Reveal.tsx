import type { ReactNode } from 'react';

export function Reveal({ id, open, onClosed, children }: { id: string; open: boolean; onClosed: () => void; children: ReactNode }) {
  return (
    <div id={id} className="row-reveal" data-open={open || undefined} inert={!open} onTransitionEnd={(event) => { if (!open && event.target === event.currentTarget) onClosed(); }}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
