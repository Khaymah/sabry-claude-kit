import { useLayoutEffect, useState, type RefObject } from 'react';

interface Held {
  signature: string;
  width: number;
  widths: Record<string, number>;
  height: number;
  fits: boolean;
}

export function useHeldWidths(wrapper: RefObject<HTMLElement | null>, steady: boolean, signature: string, rows: unknown): Held | null {
  const [held, setHeld] = useState<Held | null>(null);

  useLayoutEffect(() => {
    const node = wrapper.current;
    if (!steady || !node) return;
    const measure = () => {
      const width = node.clientWidth;
      const heads = [...node.querySelectorAll<HTMLElement>('thead th[data-col]')];
      const widths = Object.fromEntries(heads.map((th) => [th.dataset.col!, Math.floor(th.getBoundingClientRect().width)]));
      const height = Math.floor(node.getBoundingClientRect().height);
      const fits = node.scrollWidth <= width + 1;
      setHeld((prev) => {
        if (!prev || prev.signature !== signature || Math.abs(prev.width - width) > 1) return { signature, width, widths, height: 0, fits };
        const loose = Object.keys(prev.widths).length === 0;
        if (prev.fits && !fits && !loose) return { ...prev, widths: {} };
        if (loose) return { ...prev, widths, fits };
        const next = Object.fromEntries(Object.entries(widths).map(([id, w]) => [id, Math.max(w, prev.widths[id] ?? 0)]));
        const same = height <= prev.height && Object.entries(next).every(([id, w]) => prev.widths[id] === w);
        return same ? prev : { signature, width, widths: next, height: Math.max(height, prev.height), fits };
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const table = node.querySelector('table');
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [wrapper, steady, signature, rows]);

  return held?.signature === signature ? held : null;
}
