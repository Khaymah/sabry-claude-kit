export type Pin = 'start' | 'end';

export function arrange(order: string[], hidden: string[], pins: Record<string, Pin>): { start: string[]; middle: string[]; end: string[] } {
  const shown = order.filter((id) => !hidden.includes(id));
  return {
    start: shown.filter((id) => pins[id] === 'start'),
    middle: shown.filter((id) => !pins[id]),
    end: shown.filter((id) => pins[id] === 'end'),
  };
}

export function togglePin(pins: Record<string, Pin>, id: string, side: Pin): Record<string, Pin> {
  const next = { ...pins };
  if (next[id] === side) delete next[id];
  else next[id] = side;
  return next;
}

export function reorderShown(order: string[], shown: string[], from: number, to: number): string[] {
  const next = order.filter((id) => id !== shown[from]);
  if (from === to) return order;
  next.splice(order.indexOf(shown[to]!), 0, shown[from]!);
  return next;
}

export interface Box {
  left: number;
  width: number;
}

const middle = (box: Box) => box.left + box.width / 2;

export function dropSpot(boxes: Box[], from: number, dx: number, rtl: boolean): { to: number; shifts: number[] } {
  const sign = rtl ? -1 : 1;
  const held = boxes[from]!;
  const at = (middle(held) + dx) * sign;
  const start = (box: Box) => (rtl ? -(box.left + box.width) : box.left);
  const moved = start(held) + dx * sign;
  const atEnd = moved + held.width >= Math.max(...boxes.map((box) => start(box) + box.width)) - 0.5;
  const atStart = moved <= Math.min(...boxes.map(start)) + 0.5;
  const to = atEnd && dx * sign > 0 ? boxes.length - 1 : atStart && dx * sign < 0 ? 0 : boxes.filter((box, i) => i !== from && middle(box) * sign < at).length;
  const shifts = boxes.map((_, i) => {
    if (i === from) return dx;
    if (from < i && i <= to) return -sign * held.width;
    if (to <= i && i < from) return sign * held.width;
    return 0;
  });
  return { to, shifts };
}
