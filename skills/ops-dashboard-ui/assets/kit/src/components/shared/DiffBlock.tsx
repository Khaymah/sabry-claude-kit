import { diffKinds, type DiffKind } from '@/lib/diffKinds';
import { cn } from '@/lib/utils';
import { visibleCode } from '@/lib/visible';

const TONE: Record<DiffKind, string> = {
  add: 'bg-success/10 text-success-text',
  del: 'bg-destructive/10 text-danger-text',
  same: 'text-foreground',
  hunk: 'text-info',
  meta: 'text-muted-foreground',
};

export function DiffBlock({ lines, label, git = false, wrap = false, className }: { lines: string[]; label: string; git?: boolean; wrap?: boolean; className?: string }) {
  const kinds = diffKinds(lines, git);
  return (
    <pre dir="ltr" aria-label={label} tabIndex={0} className={cn('m-0 max-h-[60dvh] overflow-auto rounded-xl border border-border bg-surface py-2 font-mono text-xs leading-5', className)}>
      {lines.map((line, index) => (
        <span key={index} className={cn('block px-3', wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'min-w-max whitespace-pre', TONE[kinds[index]!])}>
          {visibleCode(line.replace(/\r$/, '')) || ' '}
        </span>
      ))}
    </pre>
  );
}
