import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/formatDate';
import type { Store } from '@/lib/store';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import { useToday } from '@/lib/useNow';
import { ConditionsPanel, type ConditionColumn } from './ConditionsPanel';
import { matcherOf, type Condition, type Draft, type Filtered, type Problem } from './conditions';

const PAUSE_MS = 350;

export interface Judged {
  list: Draft[];
  problemAt: number;
  problem: Problem | null;
  ready: Condition[] | null;
  dirty: boolean;
}

export type DraftStore = Store<{ draft: Draft[] | null }>;
export type LabelledColumn<T> = Filtered<T> & { label: string };

export interface LiveConditionsProps<T> {
  store: DraftStore;
  judge: (draft: Draft[] | null) => Judged;
  columns: Array<LabelledColumn<T>>;
  rows: T[];
  search: (row: T) => boolean;
  remote: boolean;
  countFor?: (conditions: Condition[]) => Promise<number>;
  scope: string;
  apply?: (ready: Condition[]) => void;
}

function useServerCount(countFor: ((conditions: Condition[]) => Promise<number>) | undefined, asked: string | null) {
  const [answer, setAnswer] = useState<{ asked: string; count: number | null } | null>(null);
  const latest = useRef(countFor);
  useEffect(() => {
    latest.current = countFor;
  });
  const counts = Boolean(countFor);
  useEffect(() => {
    if (!counts || asked === null) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void latest.current!(JSON.parse(asked.slice(asked.lastIndexOf('\n') + 1)) as Condition[]).then(
        (count) => { if (!stale) setAnswer({ asked, count }); },
        () => { if (!stale) setAnswer({ asked, count: null }); },
      );
    }, PAUSE_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [counts, asked]);
  const current = answer && answer.asked === asked ? answer : null;
  return { count: current?.count ?? null, failed: current !== null && current.count === null };
}

export function LiveConditions<T>({ store, judge, columns, rows, search, remote, countFor, scope, apply }: LiveConditionsProps<T>) {
  const { t } = useTranslation();
  const now = useToday();
  const { draft } = store.use();
  const { list, problemAt, problem, ready, dirty } = judge(draft);
  const signature = ready && list.length ? JSON.stringify(ready) : null;
  const settled = useDebouncedValue(signature, PAUSE_MS);
  const counted = useMemo(() => {
    if (remote || !settled) return null;
    const match = matcherOf(columns, JSON.parse(settled) as Condition[], now);
    return rows.filter((row) => search(row) && match(row)).length;
  }, [remote, settled, columns, rows, search, now]);
  const server = useServerCount(countFor, remote && signature ? `${scope}\n${signature}` : null);
  const count = remote ? server.count : settled === signature ? counted : null;

  const status = (() => {
    if (problem) return t('smart.missingIn', { n: problemAt + 1, what: t(`smart.missing.${problem}`) });
    if (!signature) return '';
    if (server.failed) return t('smart.countFailed');
    if (count !== null) return t('smart.matches', { count, formatted: formatNumber(count) });
    return countFor || !remote ? t('smart.counting') : '';
  })();

  const shown = useMemo<ConditionColumn[]>(() => columns.map((c) => {
    const filter = c.filter!;
    if (filter.kind !== 'choice') return { id: c.id, label: c.label, kind: filter.kind, options: [] };
    const options = remote ? filter.options : filter.options.map((o) => ({ ...o, count: rows.filter(matcherOf(columns, [{ column: c.id, op: 'any', value: [o.value] }], 0)).length }));
    return { id: c.id, label: c.label, kind: filter.kind, options };
  }), [columns, rows, remote]);

  return (
    <ConditionsPanel
      columns={shown}
      draft={list}
      onDraft={(next) => store.set({ draft: next })}
      status={status}
      applying={list.length > 0 || dirty}
      canApply={dirty && Boolean(ready)}
      apply={apply ? () => { if (ready) apply(ready); } : undefined}
    />
  );
}
