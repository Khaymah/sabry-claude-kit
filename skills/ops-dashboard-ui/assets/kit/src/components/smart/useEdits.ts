import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { inTime, loadAgain } from '@/app/connection';
import { formatNumber } from '@/lib/formatDate';
import { cellId, forget, rebase, splitAnswer, undoCells, type Batch, type CellChange, type EditResult, type Written } from './editModel';
import type { useUndoToasts } from './useUndoToasts';

const NAMED = 3;

export interface EditsAsked {
  onEdit?: (changes: CellChange[]) => Promise<EditResult>;
  present: ReadonlySet<string>;
  dataOf: (row: string, column: string) => string;
  nameOf: (row: string) => string;
  onReload?: () => unknown;
  onWrite: () => void;
  strays: (rows: string[]) => boolean;
  toasts: ReturnType<typeof useUndoToasts>;
}

export function useEdits({ onEdit, present, dataOf, nameOf, onReload, onWrite, strays, toasts }: EditsAsked) {
  const { t } = useTranslation();
  const [sending, setSending] = useState<ReadonlyMap<string, { seq: number; value: string }>>(() => new Map());
  const [saved, setSaved] = useState<ReadonlyMap<string, string>>(() => new Map());
  const writers = useRef(new Map<string, number>());
  const batches = useRef<ReadonlyMap<number, Batch>>(new Map());
  const count = useRef(0);

  const valueOf = (row: string, column: string) => {
    const id = cellId(row, column);
    return sending.get(id)?.value ?? (present.has(row) ? undefined : saved.get(id)) ?? dataOf(row, column);
  };
  const latest = useRef({ onEdit, valueOf, nameOf, onReload, onWrite, strays, toasts });
  useLayoutEffect(() => {
    latest.current = { onEdit, valueOf, nameOf, onReload, onWrite, strays, toasts };
  });

  const words = (key: string, n: number, more?: Record<string, string>) => t(`smart.${key}`, { count: n, formatted: formatNumber(n), ...more });
  const named = (rows: string[]) => {
    const names = rows.slice(0, NAMED).map(latest.current.nameOf).join(t('smart.comma'));
    return rows.length > NAMED ? `${names} ${words('andMore', rows.length - NAMED)}` : names;
  };

  const write = (cells: Written[], skipped: number, undoable: boolean, same = false) => {
    const send = latest.current.onEdit;
    if (!send) return;
    const left = skipped ? words('skipped', skipped) : '';
    if (!cells.length) {
      const why = [same ? t('smart.allAlready') : '', left].filter(Boolean).join(' · ');
      if (why) toast.info(why);
      return;
    }
    count.current += 1;
    const seq = count.current;
    const sent: Written[] = cells.map((cell) => ({ ...cell, prior: writers.current.get(cellId(cell.row, cell.column)) }));
    for (const cell of sent) writers.current.set(cellId(cell.row, cell.column), seq);
    batches.current = new Map(batches.current).set(seq, { seq, cells: sent });
    latest.current.onWrite();
    setSending((now) => new Map([...now, ...sent.map((cell) => [cellId(cell.row, cell.column), { seq, value: cell.to }] as const)]));

    const name = `edit-${seq}`;
    let good: ReadonlySet<string> = new Set(sent.map((cell) => cell.row));
    const undo = () => {
      const batch = batches.current.get(seq)!;
      const back = undoCells(batch, good, (cell) => latest.current.valueOf(cell.row, cell.column), writers.current);
      latest.current.toasts.close(name);
      if (back.length) write(back, 0, false);
      else toast.info(t('smart.nothingToUndo'));
    };
    const offered = () => (undoable && good.size ? undo : undefined);
    if (undoable) toasts.show({ name, text: [words('changed', good.size), left].filter(Boolean).join(' · '), undo: offered(), waiting: true });

    void inTime(() => send(sent.map(({ row, column, to }) => ({ row, column, value: to }))))
      .catch(() => null)
      .then(async (answer) => {
        const { ok, failed, unknown } = splitAnswer(sent.map((cell) => cell.row), answer);
        const unconfirmed = sent.filter((cell) => unknown.includes(cell.row));
        const loaded = unconfirmed.length > 0 && (await loadAgain(latest.current.onReload));
        good = new Set(ok);
        const lost = sent.filter((cell) => !good.has(cell.row));
        const refused = batches.current.get(seq)!.cells.filter((cell) => failed.includes(cell.row));
        batches.current = forget(rebase(batches.current, refused), seq, unconfirmed);
        for (const cell of lost) {
          const key = cellId(cell.row, cell.column);
          if (writers.current.get(key) !== seq) continue;
          if (cell.prior === undefined) writers.current.delete(key);
          else writers.current.set(key, cell.prior);
        }
        setSaved((now) => {
          const next = new Map([...now, ...sent.filter((cell) => good.has(cell.row) && writers.current.get(cellId(cell.row, cell.column)) === seq).map((cell) => [cellId(cell.row, cell.column), cell.to] as const)]);
          for (const cell of unconfirmed) next.delete(cellId(cell.row, cell.column));
          return next;
        });
        setSending((now) => new Map([...now].filter(([, value]) => value.seq !== seq)));
        latest.current.toasts.afterRender(() => {
          const changed = good.size || !unconfirmed.length ? words('changed', good.size) : '';
          const notes = [
            undoable ? changed : lost.length ? '' : t('smart.undone'),
            left,
            failed.length ? words('notChanged', failed.length, { names: named(failed) }) : '',
            unconfirmed.length ? t(loaded ? 'smart.unconfirmed' : 'smart.unconfirmedReload') : '',
            latest.current.strays([...good]) ? t('smart.stays') : '',
          ];
          latest.current.toasts.show({ name, text: notes.filter(Boolean).join(' · '), tone: lost.length ? 'warning' : 'success', undo: unconfirmed.length ? undefined : offered() });
        });
      });
  };

  return { valueOf, write };
}
