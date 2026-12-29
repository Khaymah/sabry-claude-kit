import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const TARGET = '[data-truncate], button, a[href], [role="button"]';

interface Tip {
  text: string;
  x: number;
  y: number;
  below: boolean;
  side?: 'left' | 'right';
}

function labelOf(el: HTMLElement): string {
  if (el.dataset.noTip !== undefined) return '';
  if (el.dataset.tip) return el.dataset.tip;
  if ((el.innerText || '').trim()) return '';
  return (el.dataset.tipTitle ?? el.getAttribute('title') ?? el.getAttribute('aria-label') ?? '').trim();
}

export function GlobalTooltip() {
  const [tip, setTip] = useState<Tip | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [shift, setShift] = useState(0);

  useEffect(() => {
    if (window.matchMedia('(hover: none)').matches) return undefined;
    let current: HTMLElement | null = null;
    let timer = 0;
    const restore = () => {
      if (current && current.dataset.tipTitle !== undefined) {
        current.setAttribute('title', current.dataset.tipTitle);
        delete current.dataset.tipTitle;
      }
    };
    const hide = () => {
      window.clearTimeout(timer);
      restore();
      current = null;
      setTip(null);
    };
    const show = (el: HTMLElement) => {
      const text = labelOf(el);
      if (!text) return hide();
      if (el === current) return;
      hide();
      current = el;
      const title = el.getAttribute('title');
      if (title !== null) {
        el.dataset.tipTitle = title;
        el.removeAttribute('title');
      }
      timer = window.setTimeout(() => {
        if (current !== el || !el.isConnected) return;
        const rect = el.getBoundingClientRect();
        if (el.dataset.tipSide !== undefined) {
          const side = rect.left > window.innerWidth / 2 ? 'left' : 'right';
          return setTip({ text, x: side === 'left' ? rect.left - 10 : rect.right + 10, y: rect.top + rect.height / 2, below: false, side });
        }
        const below = rect.top < 44;
        setTip({ text, x: rect.left + rect.width / 2, y: below ? rect.bottom + 6 : rect.top - 6, below });
      }, 120);
    };
    const closestTarget = (node: EventTarget | null) => (node instanceof Element ? (node.closest(TARGET) as HTMLElement | null) : null);
    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const el = closestTarget(event.target);
      if (el) show(el);
      else if (current) hide();
    };
    const onFocus = (event: FocusEvent) => {
      const el = closestTarget(event.target);
      if (el && el.matches(':focus-visible')) show(el);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', hide);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', hide);
    return () => {
      hide();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('scroll', hide, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', hide);
    };
  }, []);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!tip || !box) return;
    const half = box.offsetWidth / 2;
    const left = tip.x - half;
    const right = tip.x + half;
    setShift(left < 8 ? 8 - left : right > window.innerWidth - 8 ? window.innerWidth - 8 - right : 0);
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div
      ref={boxRef}
      role="tooltip"
      className={`pointer-events-none fixed z-[1000] max-w-[16rem] rounded-md border border-input bg-card px-2 py-1 text-xs font-medium text-strong shadow-lg ${tip.side ? 'whitespace-nowrap' : ''}`}
      style={{ left: tip.side ? tip.x : tip.x + shift, top: tip.y, transform: tip.side ? `translate(${tip.side === 'left' ? '-100%' : '0'}, -50%)` : `translate(-50%, ${tip.below ? '0' : '-100%'})` }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
