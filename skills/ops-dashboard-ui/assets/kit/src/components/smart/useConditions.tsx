import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { FilterSlot } from '@/components/filters';
import { formatDate, formatNumber } from '@/lib/formatDate';
import { createStore } from '@/lib/store';
import { useToday } from '@/lib/useNow';
import { useAddress } from './address';
import { draftOf, matcherOf, operatorsOf, readConditions, readDraft, writeConditions, type Condition, type Draft } from './conditions';
import { LiveConditions, type Judged, type LabelledColumn } from './LiveConditions';

export interface ConditionsAsked<T> {
  table: string;
  columns: Array<LabelledColumn<T>>;
  rows: T[];
  search: (row: T) => boolean;
  remote?: { conditions?: boolean; countFor?: (conditions: Condition[]) => Promise<number> };
  scope: string;
  onApply: (matches: (row: T) => boolean) => void;
}

function useClaim() {
  const [ids, setIds] = useState<string[]>([]);
  const claim = useCallback((id: string) => {
    setIds((now) => [...now, id]);
    return () => setIds((now) => now.filter((x) => x !== id));
  }, []);
  return [ids[0], claim] as const;
}

export function useConditions<T>({ table, columns, rows, search, remote, scope, onApply }: ConditionsAsked<T>) {
  const { t } = useTranslation();
  const now = useToday();
  const filterable = columns.filter((c) => c.filter);
  const enabled = filterable.length > 0 && (!remote || Boolean(remote.conditions));
  const name = `where.${table}`;
  const { value, write } = useAddress(name);
  const raw = enabled ? value : '';

  const [address, setAddress] = useState(() => {
    const read = readConditions(filterable, raw);
    return { seen: raw, applied: read.conditions, bad: read.dropped ? 1 : 0 };
  });
  if (address.seen !== raw) {
    const own = raw === writeConditions(address.applied);
    const read = own ? null : readConditions(filterable, raw);
    setAddress({ seen: raw, applied: read ? read.conditions : address.applied, bad: address.bad + (read?.dropped ? 1 : 0) });
  }
  const held = address.applied;
  const wanted = writeConditions(held);
  useEffect(() => {
    if (enabled && address.seen !== wanted) write(wanted);
  }, [enabled, address.seen, wanted, write]);
  useEffect(() => {
    if (address.bad) toast.warning(t('smart.badAddress'), { id: name });
  }, [address.bad, name, t]);

  const kindOf = (id: string) => filterable.find((c) => c.id === id)?.filter?.kind;
  const known = ({ column, op }: Condition | Draft) => {
    const kind = kindOf(column);
    return Boolean(kind && operatorsOf(kind).includes(op));
  };
  const applied = held.filter(known);
  const set = (next: Condition[]) => setAddress((current) => ({ ...current, applied: next }));

  const [store] = useState(() => createStore<{ draft: Draft[] | null }>({ draft: null }));
  useEffect(() => {
    store.set({ draft: null });
  }, [store, wanted]);
  const judge = (draft: Draft[] | null): Judged => {
    const list = (draft ?? applied.map((c, i) => draftOf(i + 1, c))).filter(known);
    const read = list.map((d) => readDraft(kindOf(d.column)!, d));
    const problemAt = read.findIndex((x) => typeof x === 'string');
    const found = read[problemAt];
    const ready = problemAt < 0 ? (read as Condition[]) : null;
    const dirty = draft !== null && (ready ? writeConditions(ready) !== writeConditions(applied) : true);
    return { list, problemAt, problem: typeof found === 'string' ? found : null, ready, dirty };
  };

  const apply = (ready: Condition[]) => {
    set(ready);
    store.set({ draft: null });
    onApply(matcherOf(filterable, ready, now));
  };
  const clear = () => {
    set([]);
    store.set({ draft: null });
  };

  const day = (text: string) => formatDate(`${text}T12:00`);
  const words = ({ column, op, value: held }: Condition): string => {
    const own = filterable.find((c) => c.id === column)!;
    const filter = own.filter!;
    const one = (x: string | number) => {
      if (filter.kind === 'choice') return filter.options.find((o) => o.value === x)?.label ?? String(x);
      if (filter.kind === 'number') return formatNumber(Number(x));
      return filter.kind === 'date' ? day(String(x)) : String(x);
    };
    if (op === 'last') return t('smart.pillLast', { column: own.label, count: held as number, formatted: formatNumber(held as number) });
    const values = held === null ? '' : Array.isArray(held) ? held.map(one).join(op === 'between' ? ' – ' : t('smart.comma')) : one(held);
    return `${own.label}: ${t(`smart.op.${op}`)} ${values}`.trim();
  };
  const pills = applied.map((c, i) => {
    const same = applied.slice(0, i).filter((x) => writeConditions([x]) === writeConditions([c])).length;
    return { key: `where:${writeConditions([c])}:${same}`, label: words(c), onRemove: () => set(held.filter((x) => x !== c)) };
  });

  const [buttonOwner, claimButton] = useClaim();
  const [pillsOwner, claimPills] = useClaim();

  const slot: FilterSlot | null = enabled
    ? {
        count: applied.length,
        open: () => { if (!judge(store.get().draft).dirty) store.set({ draft: null }); },
        section: (done) => (
          <LiveConditions
            store={store}
            judge={judge}
            columns={filterable}
            rows={rows}
            search={search}
            remote={Boolean(remote)}
            countFor={remote?.countFor}
            scope={scope}
            apply={done ? (ready) => { apply(ready); done(); } : undefined}
          />
        ),
        subscribe: store.subscribe,
        waiting: () => {
          const { dirty, ready } = judge(store.get().draft);
          return dirty ? (ready ? 'ready' : 'blocked') : '';
        },
        apply: () => {
          const { ready } = judge(store.get().draft);
          if (ready) apply(ready);
        },
        pills,
        clear,
        buttonOwner,
        pillsOwner,
        claimButton,
        claimPills,
      }
    : null;

  const match = applied.length && !remote ? matcherOf(filterable, applied, now) : null;
  return { slot, applied, key: writeConditions(applied), match, clear, buttonTaken: buttonOwner !== undefined, pillsTaken: pillsOwner !== undefined };
}
