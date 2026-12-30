import { useId, useState, type ReactNode } from 'react';
import { Reveal } from '@/components/shared';
import { motionOff } from '@/lib/motion';
import { ExpandButton } from './ExpandButton';
import { keptKeys, domKey } from './tableModel';

export interface RowSummariesAsked<T> {
  rowKey: (row: T) => string;
  nameOf: (row: T) => string;
  expand?: (row: T) => ReactNode;
  visible: () => ReadonlySet<string>;
  pending: boolean;
  phone: boolean;
}

export function useRowSummaries<T>({ rowKey, nameOf, expand, visible, pending, phone }: RowSummariesAsked<T>) {
  const uid = useId();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  if (!pending) {
    const seen = visible();
    if (keptKeys(open, seen) !== open) setOpen(keptKeys(open, seen));
    if (keptKeys(leaving, seen) !== leaving) setLeaving(keptKeys(leaving, seen));
  }
  const without = (set: ReadonlySet<string>, key: string) => new Set([...set].filter((x) => x !== key));
  const toggle = (key: string) => {
    if (open.has(key)) {
      setOpen(without(open, key));
      if (!motionOff()) setLeaving(new Set([...leaving, key]));
    } else {
      setOpen(new Set([...open, key]));
      setLeaving(without(leaving, key));
    }
  };
  const expandButton = expand ? (row: T) => <ExpandButton open={open.has(rowKey(row))} name={nameOf(row)} controls={`${uid}${domKey(rowKey(row))}`} onClick={() => toggle(rowKey(row))} /> : undefined;
  const summary = expand ? (row: T) => {
    const key = rowKey(row);
    if (!open.has(key) && !leaving.has(key)) return null;
    return (
      <Reveal id={`${uid}${domKey(key)}`} open={open.has(key)} onClosed={() => setLeaving((set) => without(set, key))}>
        <div className={phone ? 'border-t border-row-line pt-2' : 'px-2.5 py-2 whitespace-normal'}>{expand(row)}</div>
      </Reveal>
    );
  } : undefined;
  return { expandButton, summary };
}
