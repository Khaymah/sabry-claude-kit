import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointer, type RefObject } from 'react';
import { toast } from 'sonner';
import { motionOff } from '@/lib/motion';
import { nearestZone, type Zone } from './orgTree';

const LIFT = 6;
const HOLD_MS = 320;
const EDGE = 56;
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

interface Point { x: number; y: number }
interface Active {
  id: string;
  pointer: number;
  start: Point;
  at: Point;
  grab: Point;
  ghost: HTMLElement | null;
  zones: Zone[];
  home: string | null;
  frame: number;
}

export interface CardDragOptions {
  canvas: RefObject<HTMLDivElement | null>;
  inner: RefObject<HTMLDivElement | null>;
  zoom: number;
  targetsOf: (id: string) => { home: string | null; teams: string[] };
  onDrop: (id: string, team: string) => void;
  whyNot: (id: string) => string;
}

const cardOf = (root: HTMLElement | null, id: string) => root?.querySelector<HTMLElement>(`[data-person="${id}"]`) ?? null;

function settle(ghost: HTMLElement, home: HTMLElement | null) {
  const back = home?.getBoundingClientRect();
  if (!back || motionOff()) {
    ghost.remove();
    return;
  }
  const move = ghost.animate([{ transform: ghost.style.transform }, { transform: `translate(${back.left}px, ${back.top}px)` }], { duration: 220, easing: EASE });
  move.onfinish = () => ghost.remove();
  move.oncancel = () => ghost.remove();
}

export function useCardDrag(options: CardDragOptions) {
  const { canvas, inner } = options;
  const live = useRef(options);
  const active = useRef<Active | null>(null);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const hold = useRef(0);
  const pick = useRef<() => void>(() => undefined);
  const swallow = useRef(false);
  const places = useRef(new Map<string, Point>());
  const landed = useRef<{ id: string; at: Point } | null>(null);
  const [held, setHeld] = useState<{ id: string; over: string | null } | null>(null);

  useEffect(() => {
    live.current = options;
  });

  useLayoutEffect(() => {
    const root = inner.current;
    if (!root) return;
    const zoom = live.current.zoom || 1;
    const origin = root.getBoundingClientRect();
    const next = new Map<string, Point>();
    const dropped = landed.current;
    landed.current = null;
    root.querySelectorAll<HTMLElement>('[data-person]').forEach((el) => {
      const r = el.getBoundingClientRect();
      const at = { x: (r.left - origin.left) / zoom, y: (r.top - origin.top) / zoom };
      const id = el.dataset.person!;
      next.set(id, at);
      if (!dropped || motionOff()) return;
      const mine = dropped.id === id;
      const from = mine ? { x: (dropped.at.x - origin.left) / zoom, y: (dropped.at.y - origin.top) / zoom } : places.current.get(id);
      if (!from || (Math.abs(from.x - at.x) < 1 && Math.abs(from.y - at.y) < 1)) return;
      el.animate([{ transform: `translate(${from.x - at.x}px, ${from.y - at.y}px)`, ...(mine ? { zIndex: 20 } : {}) }, { transform: 'none', ...(mine ? { zIndex: 20 } : {}) }], { duration: 280, easing: EASE });
    });
    places.current = next;
  });

  useEffect(() => {
    const paint = () => {
      const d = active.current;
      if (!d?.ghost) return;
      d.ghost.style.transform = `translate(${d.at.x - d.grab.x}px, ${d.at.y - d.grab.y}px)`;
      const box = canvas.current!;
      const over = nearestZone(d.zones, d.at.x + box.scrollLeft, d.at.y + box.scrollTop);
      const team = over && over !== d.home ? over : null;
      setHeld((now) => (now && now.over === team ? now : { id: d.id, over: team }));
    };

    const finish = (drop: boolean) => {
      window.clearTimeout(hold.current);
      pan.current = null;
      const d = active.current;
      active.current = null;
      if (!d) return;
      cancelAnimationFrame(d.frame);
      document.documentElement.style.cursor = '';
      if (!d.ghost) return;
      swallow.current = true;
      window.setTimeout(() => { swallow.current = false; }, 0);
      const ghost = d.ghost;
      const box = canvas.current!;
      const over = nearestZone(d.zones, d.at.x + box.scrollLeft, d.at.y + box.scrollTop);
      const at = { x: d.at.x - d.grab.x, y: d.at.y - d.grab.y };
      setHeld(null);
      if (drop && over && over !== d.home) {
        ghost.remove();
        landed.current = { id: d.id, at };
        live.current.onDrop(d.id, over);
        return;
      }
      settle(ghost, cardOf(inner.current, d.id));
    };

    const lift = () => {
      const d = active.current;
      const card = d && cardOf(inner.current, d.id);
      const box = canvas.current;
      if (!d || !card || !box || d.ghost) return;
      const { home, teams } = live.current.targetsOf(d.id);
      if (!teams.length) {
        toast(live.current.whyNot(d.id));
        swallow.current = true;
        window.setTimeout(() => { swallow.current = false; }, 400);
        finish(false);
        return;
      }
      const rect = card.getBoundingClientRect();
      d.grab = { x: d.start.x - rect.left, y: d.start.y - rect.top };
      d.home = home;
      d.zones = [...teams, ...(home ? [home] : [])].flatMap((id) => {
        const r = inner.current!.querySelector(`[data-team="${id}"]`)?.getBoundingClientRect();
        return r ? [{ id, left: r.left + box.scrollLeft, right: r.right + box.scrollLeft, top: r.top + box.scrollTop, bottom: r.bottom + box.scrollTop }] : [];
      });
      const ghost = document.createElement('div');
      ghost.className = 'org-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      const lifted = document.createElement('div');
      lifted.className = 'org-lifted';
      lifted.style.zoom = String(live.current.zoom || 1);
      const copy = card.cloneNode(true) as HTMLElement;
      copy.removeAttribute('data-person');
      lifted.append(copy);
      ghost.append(lifted);
      document.body.append(ghost);
      d.ghost = ghost;
      document.documentElement.style.cursor = 'grabbing';
      setHeld({ id: d.id, over: null });
      const tick = () => {
        const area = box.getBoundingClientRect();
        const pull = (near: number) => (near < EDGE ? Math.ceil((EDGE - Math.max(0, near)) / 5) : 0);
        const left = box.scrollLeft;
        const top = box.scrollTop;
        box.scrollLeft += pull(area.right - d.at.x) - pull(d.at.x - area.left);
        box.scrollTop += pull(area.bottom - d.at.y) - pull(d.at.y - area.top);
        if (box.scrollLeft !== left || box.scrollTop !== top) paint();
        d.frame = requestAnimationFrame(tick);
      };
      d.frame = requestAnimationFrame(tick);
      paint();
    };
    pick.current = lift;
    const move = (event: PointerEvent) => {
      const d = active.current;
      const box = canvas.current;
      if (pan.current && box) {
        const g = pan.current;
        box.scrollLeft = g.left - (event.clientX - g.x);
        box.scrollTop = g.top - (event.clientY - g.y);
        return;
      }
      if (!d || event.pointerId !== d.pointer) return;
      d.at = { x: event.clientX, y: event.clientY };
      if (d.ghost) paint();
      else if (Math.hypot(d.at.x - d.start.x, d.at.y - d.start.y) >= LIFT) {
        if (event.pointerType === 'touch') finish(false);
        else lift();
      }
    };
    const up = (event: PointerEvent) => {
      if (!active.current || event.pointerId === active.current.pointer) finish(true);
    };
    const cancel = () => finish(false);
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && active.current?.ghost) {
        event.stopPropagation();
        finish(false);
      }
    };
    const still = (event: TouchEvent) => {
      if (active.current?.ghost) event.preventDefault();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', key, true);
    window.addEventListener('touchmove', still, { passive: false });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('touchmove', still);
      active.current?.ghost?.remove();
      finish(false);
    };
  }, [canvas, inner]);

  const handlers = {
    onPointerDown: (event: ReactPointer<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      const box = canvas.current;
      if (event.button !== 0 || !event.isPrimary || !box || target.closest('[data-no-drag]')) return;
      const id = target.closest<HTMLElement>('[data-person]')?.dataset.person;
      const at = { x: event.clientX, y: event.clientY };
      if (!id) {
        if (event.pointerType !== 'touch') pan.current = { ...at, left: box.scrollLeft, top: box.scrollTop };
        return;
      }
      active.current = { id, pointer: event.pointerId, start: at, at, grab: { x: 0, y: 0 }, ghost: null, zones: [], home: null, frame: 0 };
      if (event.pointerType === 'touch') hold.current = window.setTimeout(() => pick.current(), HOLD_MS);
    },
    onClickCapture: (event: MouseEvent) => {
      if (!swallow.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onDragStart: (event: React.DragEvent) => event.preventDefault(),
    onContextMenu: (event: MouseEvent) => {
      if (active.current?.ghost) event.preventDefault();
    },
  };
  return { held, handlers };
}
