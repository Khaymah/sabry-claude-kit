export interface PinnedColumn {
  id: string;
  pin?: 'start' | 'end';
}

export const MIN_FREE = 240;

export function pinOffsets(columns: PinnedColumn[], widthOf: (id: string) => number): Record<string, number> {
  const offsets: Record<string, number> = {};
  for (const side of ['start', 'end'] as const) {
    const pinned = columns.filter((column) => column.pin === side);
    let at = 0;
    for (const column of side === 'end' ? pinned.reverse() : pinned) {
      offsets[column.id] = at;
      at += widthOf(column.id);
    }
  }
  return offsets;
}

export function needsOffsets(columns: PinnedColumn[]): boolean {
  return columns.filter((column) => column.pin === 'start' && column.id !== '__select').length > 1 || columns.filter((column) => column.pin === 'end').length > 1;
}

export function droppedPins(columns: PinnedColumn[], widthOf: (id: string) => number, room: number): string[] {
  let free = room - MIN_FREE;
  const dropped: string[] = [];
  for (const side of ['start', 'end'] as const) {
    const pinned = columns.filter((column) => column.pin === side);
    let full = false;
    for (const column of side === 'end' ? pinned.reverse() : pinned) {
      full ||= widthOf(column.id) > free;
      if (full) dropped.push(column.id);
      else free -= widthOf(column.id);
    }
  }
  return dropped;
}

export function leadCount(ids: string[]): number {
  const first = ids.findIndex((id) => !id.startsWith('__'));
  return first < 0 ? ids.length : first;
}
