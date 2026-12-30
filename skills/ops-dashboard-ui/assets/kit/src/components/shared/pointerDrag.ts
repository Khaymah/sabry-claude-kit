import { swallowNextClick } from './swallowClick.ts';

export interface DragHandlers {
  move: (event: PointerEvent) => boolean;
  frame?: () => void;
  drop?: () => void;
  abort?: () => void;
  interrupt?: () => void;
  clear?: () => void;
  swallows?: () => boolean;
}

export interface DragHost {
  events: EventTarget;
  body: { classList: { add: (name: string) => void; remove: (name: string) => void } };
  selection: () => { removeAllRanges: () => void } | null;
  request: (step: () => void) => number;
  cancel: (frame: number) => void;
}

const browser = (): DragHost => ({
  events: window,
  body: document.body,
  selection: () => window.getSelection(),
  request: (step) => requestAnimationFrame(step),
  cancel: (frame) => cancelAnimationFrame(frame),
});

export function startPointerDrag(handlers: DragHandlers, host: DragHost = browser()): () => void {
  const listeners = new AbortController();
  let started = false;
  let over = false;
  let frame = 0;

  const loop = () => {
    handlers.frame?.();
    frame = host.request(loop);
  };
  const halt = () => {
    if (!started || over) return;
    over = true;
    host.cancel(frame);
    host.body.classList.remove('select-none');
  };
  const stop = () => {
    if (started && !over) handlers.clear?.();
    halt();
    listeners.abort();
  };
  const finish = (how: 'drop' | 'interrupt') => {
    if (started && !over) {
      halt();
      handlers[how]?.();
    }
    listeners.abort();
  };
  const on = <E extends Event>(type: string, listener: (event: E) => void) => host.events.addEventListener(type, listener as (event: Event) => void, { signal: listeners.signal, capture: true });

  on<PointerEvent>('pointermove', (event) => {
    if (!(event.buttons & 1)) return finish('interrupt');
    if (over) return;
    const moving = handlers.move(event);
    if (moving && !started) {
      started = true;
      host.body.classList.add('select-none');
      frame = host.request(loop);
    }
    if (started) host.selection()?.removeAllRanges();
  });
  on('pointerup', () => {
    if (started || handlers.swallows?.()) swallowNextClick(host.events);
    finish('drop');
  });
  on('pointercancel', () => finish('interrupt'));
  host.events.addEventListener('blur', () => finish('interrupt'), { signal: listeners.signal });
  on('dragstart', (event) => event.preventDefault());
  on<KeyboardEvent>('keydown', (event) => {
    if (event.key !== 'Escape' || !started || over) return;
    event.preventDefault();
    event.stopPropagation();
    halt();
    handlers.abort?.();
  });
  return stop;
}
