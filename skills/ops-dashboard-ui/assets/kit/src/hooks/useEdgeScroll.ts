import { useCallback, useEffect, useState, type RefObject } from 'react';

export function useEdgeScroll(ref: RefObject<HTMLElement | null>, enabled: boolean, watch: unknown = null) {
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const max = el.scrollWidth - el.clientWidth;
    const rtl = getComputedStyle(el).direction === 'rtl';
    const min = rtl ? -max : 0;
    const top = rtl ? 0 : max;
    setEdges({ left: max > 1 && el.scrollLeft > min + 1, right: max > 1 && el.scrollLeft < top - 1 });
  }, [ref, enabled]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const rtl = getComputedStyle(el).direction === 'rtl';
      el.scrollBy({ left: rtl ? -event.deltaY : event.deltaY });
    };
    el.addEventListener('scroll', measure, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
      el.removeEventListener('wheel', onWheel);
    };
  }, [ref, enabled, measure, watch]);
  const nudge = useCallback(
    (direction: -1 | 1) => {
      const el = ref.current;
      el?.scrollBy({ left: direction * Math.max(120, el.clientWidth * 0.6), behavior: 'smooth' });
    },
    [ref],
  );
  return { edges, nudge };
}
