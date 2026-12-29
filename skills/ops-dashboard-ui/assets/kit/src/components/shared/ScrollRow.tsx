import { useRef, type ReactNode } from 'react';
import { useEdgeScroll } from '@/hooks/useEdgeScroll';
import { cn } from '@/lib/utils';
import { EdgeArrows } from './EdgeArrows';

const DRAG_START = 6;

export function ScrollRow({ children, className, watch }: { children: ReactNode; className?: string; watch?: unknown }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef({ x: 0, from: 0, active: false, moved: false });
  const { edges, nudge } = useEdgeScroll(ref, true, watch);
  return (
    <div className={cn('relative min-w-0 shrink-0', className)}>
      <div
        ref={ref}
        data-scroll-row
        data-more={[edges.left && 'left', edges.right && 'right'].filter(Boolean).join(' ') || undefined}
        className={cn('flex flex-nowrap overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden', (edges.left || edges.right) && 'cursor-grab active:cursor-grabbing')}
        onPointerDown={(event) => {
          drag.current = { x: event.clientX, from: ref.current!.scrollLeft, active: event.pointerType === 'mouse' && event.button === 0, moved: false };
        }}
        onPointerMove={(event) => {
          const d = drag.current;
          if (!d.active || event.buttons === 0) return;
          const delta = event.clientX - d.x;
          if (!d.moved && Math.abs(delta) < DRAG_START) return;
          if (!d.moved) event.currentTarget.setPointerCapture(event.pointerId);
          d.moved = true;
          ref.current!.scrollLeft = d.from - delta;
        }}
        onPointerUp={() => { drag.current.active = false; }}
        onPointerCancel={() => { drag.current.active = false; }}
        onClickCapture={(event) => {
          if (!drag.current.moved) return;
          drag.current.moved = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onDragStart={(event) => event.preventDefault()}
      >
        {children}
      </div>
      <span className="max-md:hidden"><EdgeArrows edges={edges} nudge={nudge} /></span>
    </div>
  );
}
