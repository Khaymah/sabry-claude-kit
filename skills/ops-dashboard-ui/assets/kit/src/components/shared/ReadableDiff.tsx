import { Fragment, memo, useMemo, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { directionOf } from '@/lib/direction';
import { formatNumber } from '@/lib/formatDate';
import { inlineMarks, type InlineRun } from '@/lib/inlineMarks';
import { readableDiff, type DiffRow } from '@/lib/readableDiff';
import { cn } from '@/lib/utils';
import { visibleCode } from '@/lib/visible';

type Line = Exclude<DiffRow, { kind: 'gap' }>;

const SIGN: Record<Line['kind'], string> = { same: '', add: '+', del: '−', edit: '±' };
const ROW: Record<Line['kind'], string> = { same: '', add: 'bg-success/10', del: 'bg-destructive/10', edit: 'bg-muted' };
const SIGN_TONE: Record<Line['kind'], string> = { same: '', add: 'text-success-text', del: 'text-danger-text', edit: 'text-primary-text' };
const HEADING = ['text-lg', 'text-base', 'text-[15px]'];

function Words({ run, whole }: { run: InlineRun; whole: boolean }) {
  const text = visibleCode(run.text);
  const look = cn(run.bold && 'font-semibold', run.code && 'rounded border border-border bg-muted px-1 font-mono text-xs');
  const dir = run.code ? 'ltr' : undefined;
  if (run.kind === 'add') return <ins dir={dir} className={cn(look, 'text-success-text no-underline', !whole && 'mx-0.5 rounded bg-success/20 px-0.5')}>{text}</ins>;
  if (run.kind === 'del') return <del dir={dir} className={cn(look, 'text-danger-text', whole ? 'no-underline' : 'mx-0.5 rounded bg-destructive/20 px-0.5 line-through')}>{text}</del>;
  return look ? <span dir={dir} className={cn(run.bold && 'text-strong', look)}>{text}</span> : text;
}

function Cells({ runs, whole }: { runs: InlineRun[]; whole: boolean }) {
  return runs.flatMap((run, at) => {
    if (run.code || !run.text.includes('|')) return <Words key={at} run={run} whole={whole} />;
    const texts = run.text.split('|');
    return texts.map((text, cell) => (
      <Fragment key={`${at}.${cell}`}>
        {cell === 0 ? null : run.kind === 'same' ? <span className="mx-1 text-muted-foreground opacity-50">|</span> : <Words run={{ ...run, text: '|' }} whole={whole} />}
        {text ? <Words run={{ ...run, text }} whole={whole} /> : null}
      </Fragment>
    ));
  });
}

function Content({ line }: { line: Line }) {
  const { block, kind, parts } = line;
  const runs = block.type === 'code' ? parts.map((part) => ({ ...part, bold: false, code: false })) : inlineMarks(parts);
  if (block.type === 'table') return <Cells runs={runs} whole={kind !== 'edit'} />;
  return runs.map((run, at) => <Words key={at} run={run} whole={kind !== 'edit'} />);
}

const Row = memo(function Row({ line }: { line: Line }) {
  const { t } = useTranslation();
  const { block, kind, parts } = line;
  const written = kind !== 'same' && (block.type === 'heading' || block.type === 'quote') ? block.mark : '';
  const text = parts.map((part) => part.text).join('');
  const inset: CSSProperties | undefined = block.type === 'list' ? { paddingInlineStart: `${block.depth * 16}px` } : undefined;
  return (
    <div data-row={kind} className={cn('flex gap-2 px-3', ROW[kind], block.type === 'heading' && 'pt-1.5')}>
      <span aria-hidden className={cn('w-3 shrink-0 text-center font-mono', SIGN_TONE[kind])}>{SIGN[kind]}</span>
      {kind === 'same' ? null : <span className="sr-only">{t(`diff.row.${kind}`)}</span>}
      <div
        dir={block.type === 'code' ? 'ltr' : directionOf(text)}
        style={inset}
        className={cn(
          'min-w-0 flex-1 text-start whitespace-pre-wrap [overflow-wrap:anywhere]',
          block.type === 'heading' && cn('font-semibold text-strong', HEADING[block.level - 1] ?? 'text-sm'),
          block.type === 'quote' && 'border-s-2 border-primary-text ps-2',
          block.type === 'code' && 'font-mono text-xs leading-6',
          block.type === 'blank' && (kind === 'same' ? 'h-2' : 'h-4'),
        )}
      >
        {block.type === 'list' ? <span aria-hidden={block.mark === '•'} className="me-1.5 text-muted-foreground">{block.mark}</span> : null}
        {written ? <span className="me-1.5 font-mono text-xs font-normal text-muted-foreground"><bdi dir="ltr">{written}</bdi></span> : null}
        {block.type === 'blank' ? null : block.type === 'rule' && kind === 'same' ? <hr className="my-2.5 border-border" /> : <Content line={line} />}
        {line.whole ? <span className="block text-xs text-warning-text">{t('diff.whole')}</span> : null}
      </div>
    </div>
  );
});

export function ReadableDiff({ lines, label, className }: { lines: string[]; label: string; className?: string }) {
  const { t } = useTranslation();
  const rows = useMemo(() => readableDiff(lines), [lines]);
  return (
    <div role="region" aria-label={label} tabIndex={0} data-readable className={cn('max-h-[60dvh] overflow-y-auto rounded-xl border border-border bg-surface py-2 text-sm leading-6 text-foreground', className)}>
      {rows.map((row, at) => (
        <Fragment key={at}>
          {row.kind === 'gap' ? (
            <p className="m-0 my-1 border-y border-border bg-muted/50 px-3 text-center text-xs leading-6 text-muted-foreground">{t('diff.unchanged', { count: row.count, formatted: formatNumber(row.count) })}</p>
          ) : <Row line={row} />}
        </Fragment>
      ))}
    </div>
  );
}
