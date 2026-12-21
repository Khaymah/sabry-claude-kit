import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { SkeletonLine } from './Skeleton';

export const SKELETON_ROW_CAP = 30;

export interface SkeletonColumn {
  id: string;
  skeleton?: ReactNode;
  cellClassName?: string;
}

export function TableBodySkeleton({ columns, rows }: { columns: SkeletonColumn[]; rows?: number }) {
  const count = Math.max(1, Math.min(rows ?? 10, SKELETON_ROW_CAP));
  return (
    <>
      {Array.from({ length: count }, (_, r) => (
        <tr key={r} aria-hidden className="bg-card text-text">
          {columns.map((c, i) => (
            <td key={c.id} className={cn('px-2.5 py-2 whitespace-nowrap text-start text-sm', c.cellClassName)}>
              {c.skeleton ?? <SkeletonLine lineClassName={LINE_WIDTHS[(r + i) % LINE_WIDTHS.length]} />}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

const LINE_WIDTHS = ['w-[80%]', 'w-[55%]', 'w-[68%]', 'w-[90%]', 'w-[45%]'];

export function TableSkeleton({ columns, rows, className }: { columns: SkeletonColumn[]; rows?: number; className?: string }) {
  return (
    <div className={cn('data-table-container w-full', className)} role="status" aria-busy="true">
      <table className="w-full border-collapse text-start text-sm">
        <tbody>
          <TableBodySkeleton columns={columns} rows={rows} />
        </tbody>
      </table>
    </div>
  );
}
