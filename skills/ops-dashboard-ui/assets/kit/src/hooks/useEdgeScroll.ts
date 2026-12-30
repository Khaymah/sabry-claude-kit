import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export function useEdgeScroll(ref: RefObject<HTMLElement | null>, enabled: boolean, watch: unknown = null, wheel = true) {
  const [edges, setEdges] = useState({ left: false, right: false });
  const last = useRef(edges);
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const max = el.scrollWidth - el.clientWidth;
    const rtl = getComputedStyle(el).direction === 'rtl';
    const min = rtl ? -max : 0;
    const top = rtl ? 0 : max;
    const next = { left: max > 1 && el.scrollLeft > min + 1, right: max > 1 && el.scrollLeft < top - 1 };
    if (next.left === last.current.left && next.right === last.current.right) return;
    last.current = next;
    setEdges(next);
  }, [ref, enabled]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const rtl = getComputedStyle(el).direction === 'rtl';
      el.scrollBy({ left: rtl ? -event.deltaY : event.deltaY });
    };
    el.addEventListener('scroll', measure, { passive: true });
    if (wheel) el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
      el.removeEventListener('wheel', onWheel);
    };
  }, [ref, enabled, measure, watch, wheel]);
  const nudge = useCallback(
    (direction: -1 | 1) => {
      const el = ref.current;
      el?.scrollBy({ left: direction * Math.max(120, el.clientWidth * 0.6), behavior: 'smooth' });
    },
    [ref],
  );
  return { edges, nudge };
}
