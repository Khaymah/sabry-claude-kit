import { Children, Fragment, isValidElement, useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { RowActionsMenu, type RowAction } from '@/components/shared/RowActionsMenu';
import { RowExtraActions } from '@/components/shared/rowExtraActions';
import { SelectCheckbox } from '@/components/shared/SelectCheckbox';
import type { DataTableGroup, DataTableSelection } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { SmartColumn } from './SmartTable';

export interface CardGroup extends Omit<DataTableGroup, 'totals'> { totals?: Array<{ label: string; value: ReactNode }> }

export interface SmartCardsProps<T> {
  rows: T[];
  rowKey: (row: T) => string;
  columns: Array<SmartColumn<T>>;
  groupAt: (index: number) => CardGroup | null;
  onOpen?: (row: T) => void;
  canOpen?: (row: T) => boolean;
  actions?: (row: T) => ReactNode;
  moves?: (row: T) => RowAction[];
  selection?: DataTableSelection<T>;
  emptyText: ReactNode;
  blurred: boolean;
  isFolded?: (row: T) => boolean;
  expandButton?: (row: T) => ReactNode;
  expanded?: (row: T) => ReactNode;
}

const BADGES = new Set(['stage', 'status', 'state']);
const FACTS = 6;

type Slot = NonNullable<SmartColumn<unknown>['card']>;

function slotsOf<T>(columns: Array<SmartColumn<T>>): Map<string, Slot> {
  const named = columns.find((c) => c.card === 'title');
  const badge = columns.find((c) => c.card === 'badge') ?? columns.find((c, i) => i > 0 && !c.card && BADGES.has(c.id));
  return new Map(columns.map((c, i): [string, Slot] => {
    if (c === named || (!named && i === 0)) return [c.id, 'title'];
    if (c === badge) return [c.id, 'badge'];
    return [c.id, c.card ?? (c.id === 'contact' ? 'contact' : 'fact')];
  }));
}

function isEmpty(cell: ReactNode): boolean {
  if (cell === '—' || cell === '' || cell === null || cell === undefined || cell === false) return true;
  if (!isValidElement<{ children?: ReactNode }>(cell) || typeof cell.type !== 'string') return false;
  const inside = Children.toArray(cell.props.children);
  return inside.length === 1 && isEmpty(inside[0]);
}

function lone(node: ReactNode): ReactNode {
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  if (node.type === RowActionsMenu || node.type === Button) return node;
  if (node.type !== 'span' && node.type !== Fragment) return null;
  const inside = Children.toArray(node.props.children);
  return inside.length === 1 ? lone(inside[0]) : null;
}

const hollow = (node: ReactNode) => isEmpty(node) || (isValidElement<{ children?: ReactNode }>(node) && node.type === 'span' && Children.toArray(node.props.children).length === 0);

export function SmartCards<T>({ rows, rowKey, columns, groupAt, onOpen, canOpen, actions, moves, selection, emptyText, blurred, isFolded, expandButton, expanded }: SmartCardsProps<T>) {
  const { t } = useTranslation();
  const hintId = useId();
  const slots = slotsOf(columns);
  const pick = (slot: Slot) => columns.filter((c) => slots.get(c.id) === slot);
  const title = pick('title')[0]!;
  if (!rows.length) {
    return (
      <div data-cards className="flex flex-col items-center gap-1.5 rounded-2xl border border-dashed border-border px-4 py-7 text-center text-sm text-muted-foreground">
        <span className="flex size-11 items-center justify-center rounded-2xl bg-muted text-primary-text"><Inbox className="size-5" aria-hidden /></span>
        {emptyText}
      </div>
    );
  }
  return (
    <ul data-cards className={cn('turn-body m-0 flex list-none flex-col gap-1.5 p-0', blurred && 'is-turning')}>
      {onOpen ? <li id={hintId} hidden>{t('dataTable.openHint')}</li> : null}
      {rows.map((row, index) => {
        const key = rowKey(row);
        const group = groupAt(index);
        const picked = selection?.selected.has(key) ?? false;
        const blocked = selection?.isSelectable?.(row) === false;
        const toggle = () => {
          if (!selection || blocked) return;
          const next = new Set(selection.selected);
          if (!next.delete(key)) next.add(key);
          selection.onChange(next);
        };
        const opens = onOpen && (canOpen?.(row) ?? true);
        const press = selection ? toggle : opens ? () => onOpen(row) : undefined;
        const extra = selection ? [] : (moves?.(row) ?? []);
        const given = actions?.(row);
        const alone = lone(given);
        const menu = <RowActionsMenu actions={[]} />;
        const done = !extra.length ? given : hollow(given) ? menu : isValidElement(alone) && alone.type === Button ? <>{given}{menu}</> : given;
        const single = lone(done);
        const contact = pick('contact')[0];
        const badge = pick('badge')[0];
        const moved = badge && (contact || (isValidElement(single) && single.type === Button && badge.card !== 'badge')) ? badge : null;
        const facts = [...(moved ? [moved] : []), ...pick('fact')].map((c) => ({ c, cell: c.cell(row) })).filter((x) => !isEmpty(x.cell) && x.c.value(row) !== null);
        const shown = opens ? facts.slice(0, FACTS) : facts;
        const wide = pick('wide').map((c) => ({ c, cell: c.cell(row) })).filter((x) => !isEmpty(x.cell));
        const buttons = single || hollow(done) ? null : done;
        const chip = badge && !moved ? badge : null;
        return (
          <Fragment key={key}>
            {group ? (
              <li data-group={group.key} className="sticky top-0 z-[5] -mx-2 flex items-center gap-1.5 bg-background/95 px-2.5 py-1 text-[13px] font-semibold text-strong">
                <button type="button" aria-expanded={!group.folded} onClick={group.onToggle} className="flex min-h-10 min-w-0 flex-1 flex-col justify-center text-start">
                  <span className="flex items-center gap-1.5">
                    <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', group.folded && '-rotate-90 rtl:rotate-90')} aria-hidden />
                    {group.label}
                    {group.count === undefined ? null : <bdi className="font-normal tabular-nums text-muted-foreground">{group.count}</bdi>}
                  </span>
                  {group.totals?.length ? (
                    <span className="flex flex-wrap gap-x-3 font-normal text-muted-foreground">
                      {group.totals.map((total) => <span key={total.label}>{total.label} <bdi className="font-semibold tabular-nums text-strong">{total.value}</bdi></span>)}
                    </span>
                  ) : null}
                </button>
              </li>
            ) : null}
            {isFolded?.(row) ? null : (
            <li
              data-card
              role={selection && press ? 'button' : undefined}
              tabIndex={press ? 0 : undefined}
              aria-pressed={selection ? picked : undefined}
              aria-describedby={!selection && press ? hintId : undefined}
              onClick={(event) => {
                if (press && (selection || !(event.target as HTMLElement).closest('[data-prevent-row-click],a,button,input,select,textarea,label'))) press();
              }}
              onKeyDown={(event) => {
                if (!press || event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
                event.preventDefault();
                press();
              }}
              className={cn('flex flex-col gap-2 rounded-2xl border border-border bg-card p-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring', press && 'active:bg-accent/60', selection && '[&_*]:pointer-events-none', picked && 'border-primary-text/60 bg-primary-text/8', blocked && selection && 'opacity-60')}
            >
              <div className="card-head">
                {!selection && expandButton ? expandButton(row) : null}
                {selection ? <span className="pt-0.5"><SelectCheckbox label={selection.label?.(row) ?? t('smart.pick')} checked={picked} disabled={blocked} onChange={toggle} /></span> : null}
                <div className="card-title">{title.cell(row)}</div>
                {chip ? <div className="card-chip">{chip.cell(row)}</div> : null}
                {selection || (!contact && !single) ? null : <div className="card-side">{contact ? contact.cell(row) : null}<RowExtraActions value={extra}>{single}</RowExtraActions></div>}
              </div>
              {shown.length ? (
                <dl className="card-facts" data-count={shown.length}>
                  {shown.map(({ c, cell }) => (
                    <div key={c.id} className="min-w-0">
                      <dt className="truncate text-[11px] leading-4 text-muted-foreground">{c.short ?? c.label}</dt>
                      <dd className="m-0 min-w-0 text-[13px] leading-5 text-foreground">{cell}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {wide.map(({ c, cell }) => (
                <div key={c.id} className="card-wide">
                  <span className="text-[11px] leading-4 text-muted-foreground">{c.short ?? c.label}</span>
                  {cell}
                </div>
              ))}
              {!selection && expanded?.(row) ? <div data-prevent-row-click onClick={(event) => event.stopPropagation()}>{expanded(row)}</div> : null}
              {buttons && !selection ? <div data-card-actions className="border-t border-row-line pt-2"><RowExtraActions value={extra}>{buttons}</RowExtraActions></div> : null}
            </li>
            )}
          </Fragment>
        );
      })}
    </ul>
  );
}
