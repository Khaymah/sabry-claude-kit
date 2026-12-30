import { useId, useState, type ReactNode } from 'react';
import ArrowDown from 'lucide-react/dist/esm/icons/arrow-down.mjs';
import ArrowUp from 'lucide-react/dist/esm/icons/arrow-up.mjs';
import { useTranslation } from 'react-i18next';
import type { DataTableColumn } from '@/components/shared';
import type { RowAction } from '@/components/shared/RowActionsMenu';
import { EditCell } from './EditCell';
import type { CellChange, EditResult, Hold, RowMove } from './editModel';
import { MoveHandle } from './MoveHandle';
import type { SmartColumn } from './SmartTable';
import { groupKey } from './tableModel';
import type { Bucket } from './tableView';
import { useEdits } from './useEdits';
import { useFill } from './useFill';
import { useRowMove } from './useRowMove';
import { useUndoToasts } from './useUndoToasts';

export type Placed<T> = { row: T; bucket: Bucket };

export interface TableEditingAsked<T> {
  region: React.RefObject<HTMLDivElement | null>;
  columns: Array<SmartColumn<T>>;
  rows: T[];
  rowKey: (row: T) => string;
  nameOf: (row: T) => string;
  sorted: Array<Placed<T>>;
  shown: Array<Placed<T>>;
  isFolded: (row: T) => boolean;
  holdSig: string;
  setHold: (update: (now: Hold<Placed<T>> | null) => Hold<Placed<T>> | null) => void;
  setOrder: (order: string[] | null) => void;
  offset: number;
  total: number;
  follow: (index: number) => void;
  blocked: string;
  remote: boolean;
  strays: (rows: string[]) => boolean;
  onEdit?: (changes: CellChange[]) => Promise<EditResult>;
  onMove?: (move: RowMove) => Promise<EditResult>;
  onReload?: () => unknown;
}

export function useTableEditing<T>({ region, columns, rows, rowKey, nameOf, sorted, shown, isFolded, holdSig, setHold, setOrder, offset, total, follow, blocked, remote, strays, onEdit, onMove, onReload }: TableEditingAsked<T>) {
  const { t } = useTranslation();
  const [said, setSaid] = useState({ n: 0, text: '' });
  const announce = (text: string) => setSaid((now) => ({ n: now.n + 1, text }));
  const toasts = useUndoToasts();
  const reasonId = useId();
  const keysId = useId();
  const release = () => setHold(() => null);
  const editing = Boolean(onEdit) && columns.some((c) => c.edit);
  const byKey = new Map<string, T>(editing || onMove ? [...sorted.map((x) => x.row), ...rows].map((row) => [rowKey(row), row]) : []);
  const named = (key: string) => {
    const row = byKey.get(key);
    return row === undefined ? key : nameOf(row);
  };
  const editOf = (column: string) => columns.find((c) => c.id === column)?.edit;
  const can = (key: string, column: string) => {
    const row = byKey.get(key);
    const edit = editOf(column);
    return row !== undefined && edit !== undefined && (edit.can?.(row) ?? true);
  };

  const present = new Set(editing || onMove ? rows.map(rowKey) : []);
  const edits = useEdits({
    onEdit,
    onReload,
    present,
    strays,
    toasts,
    dataOf: (key, column) => {
      const row = byKey.get(key);
      if (row === undefined) return '';
      return editOf(column)?.of?.(row) ?? String(columns.find((c) => c.id === column)?.value(row) ?? '');
    },
    nameOf: named,
    onWrite: () => setHold((now) => (now?.sig === holdSig ? now : { sig: holdSig, keys: sorted.map((x) => rowKey(x.row)), items: new Map(sorted.map((x) => [rowKey(x.row), x])) })),
  });
  const fill = useFill({
    region,
    visible: () => shown.filter((x) => !isFolded(x.row)).map((x) => ({ key: rowKey(x.row), group: groupKey(x.bucket) })),
    valueOf: edits.valueOf,
    can,
    write: edits.write,
    announce,
  });
  const keys = onMove ? sorted.map((x) => rowKey(x.row)) : [];
  const move = useRowMove({ region, onMove, keys, offset, total, blocked: Boolean(blocked), nameOf: named, onOrder: setOrder, follow, announce, present, remote, release, onReload, toasts });
  const movable = keys.length > 1;
  const visible = editing ? shown.filter((x) => !isFolded(x.row)) : [];
  const inGroup = new Map<string, number>();
  for (const x of visible) inGroup.set(groupKey(x.bucket), (inGroup.get(groupKey(x.bucket)) ?? 0) + 1);
  const fillable = new Set(visible.filter((x) => inGroup.get(groupKey(x.bucket))! > 1).map((x) => rowKey(x.row)));

  const cardMoves = (row: T): RowAction[] => {
    if (!onMove || blocked || !movable) return [];
    const key = rowKey(row);
    const at = keys.indexOf(key);
    return [
      { id: '__up', label: t('smart.moveUp'), icon: ArrowUp, disabled: at <= 0, onSelect: () => move.step(key, -1, false), separatorBefore: true },
      { id: '__down', label: t('smart.moveDown'), icon: ArrowDown, disabled: at >= keys.length - 1, onSelect: () => move.step(key, 1, false) },
    ];
  };

  const decorate = (column: SmartColumn<T>): SmartColumn<T> => {
    const edit = column.edit;
    if (!editing || !edit) return column;
    return {
      ...column,
      cell: (row) => {
        const key = rowKey(row);
        if (!can(key, column.id)) return column.cell(row);
        const value = edits.valueOf(key, column.id);
        return <EditCell draggable={fillable.has(key)} label={`${column.label}: ${nameOf(row)}`} value={value} options={edit.options} describedBy={keysId} onChange={(next) => edits.write([{ row: key, column: column.id, from: value, to: next }], 0, true)} />;
      },
    };
  };

  const reason = blocked ? t(`smart.blocked.${blocked}`) : undefined;
  const moveColumn: DataTableColumn<T> | null = onMove
    ? {
        id: '__move',
        header: <span className="sr-only">{t('smart.order')}</span>,
        pin: 'start',
        headerClassName: 'w-10 pe-0',
        cellClassName: 'w-10 pe-0',
        skeleton: <span />,
        cell: (row) => (movable ? <MoveHandle name={nameOf(row)} reason={reason} describedBy={reasonId} onStep={(by) => move.step(rowKey(row), by)} /> : null),
      }
    : null;

  const extras: ReactNode = editing || onMove ? (
    <>
      {reason ? <span id={reasonId} hidden>{reason}</span> : null}
      {editing ? <span id={keysId} hidden>{t('smart.fillKeys')}</span> : null}
      <span role="status" className="sr-only"><span key={said.n}>{said.text}</span></span>
    </>
  ) : null;

  const handlers = editing || onMove
    ? {
        onPointerDown: (event: React.PointerEvent) => {
          fill.onPointerDown(event);
          move.onPointerDown(event);
        },
        onKeyDownCapture: fill.onKeyDownCapture,
        onBlurCapture: fill.onBlurCapture,
      }
    : undefined;

  return { decorate, editing, moveColumn, extras, handlers, cardMoves };
}
