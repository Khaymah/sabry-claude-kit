import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { droppedPins, needsOffsets, pinOffsets, type PinnedColumn } from './tableCells';

export function usePinnedColumns<C extends PinnedColumn>(wrapper: RefObject<HTMLElement | null>, columns: C[]) {
  const [fit, setFit] = useState<{ dropped: string[]; offsets: Record<string, number> }>({ dropped: [], offsets: {} });
  const signature = columns.map((c) => `${c.id}:${c.pin ?? ''}`).join();
  const latest = useRef(columns);
  useLayoutEffect(() => {
    latest.current = columns;
  });
  useLayoutEffect(() => {
    const node = wrapper.current;
    if (!node) return;
    const measure = () => {
      if (!node.clientWidth) return;
      const widths = new Map([...node.querySelectorAll<HTMLElement>('thead th[data-col]')].map((th) => [th.dataset.col!, th.getBoundingClientRect().width]));
      const widthOf = (id: string) => widths.get(id) ?? 0;
      const dropped = droppedPins(latest.current, widthOf, node.clientWidth);
      const kept = latest.current.map((c) => (dropped.includes(c.id) ? { ...c, pin: undefined } : c));
      const next = { dropped, offsets: needsOffsets(kept) ? pinOffsets(kept, widthOf) : {} };
      setFit((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.querySelectorAll('thead th[data-col]').forEach((th) => observer.observe(th));
    return () => observer.disconnect();
  }, [wrapper, signature]);

  const fitted: C[] = fit.dropped.length ? columns.map((c) => (fit.dropped.includes(c.id) ? { ...c, pin: undefined } : c)) : columns;
  const styleOf = (c: C): CSSProperties | undefined => {
    const at = fit.offsets[c.id];
    if (!c.pin || at === undefined) return undefined;
    return c.pin === 'start' ? { insetInlineStart: at } : { insetInlineEnd: at };
  };
  return { fitted, styleOf };
}
