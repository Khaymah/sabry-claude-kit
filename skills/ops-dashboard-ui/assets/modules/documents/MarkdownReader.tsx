import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChipGroup } from '@/components/filters';
import { MarkdownView } from './MarkdownView';
import { hidesText } from './markdown';

export function MarkdownReader({ content, reveal, onEdit }: { content: string; reveal?: (text: string) => string; onEdit?: () => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'rendered' | 'raw'>('rendered');
  const hidden = useMemo(() => hidesText(content, reveal ? 'site' : 'whole'), [content, reveal]);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5" data-wrap>
        <span className="text-xs text-muted-foreground"><bdi dir="ltr">.md</bdi> · Markdown</span>
        <ChipGroup<'rendered' | 'raw'>
          label={t('diff.view.label')}
          value={mode}
          onChange={setMode}
          options={[{ value: 'rendered', label: t('diff.view.rendered') }, { value: 'raw', label: t('diff.view.raw') }]}
        />
      </div>
      {mode === 'raw' ? (
        <pre dir="auto" onDoubleClick={onEdit} className="m-0 rounded-xl border border-border bg-surface p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground">{reveal ? reveal(content) : content}</pre>
      ) : (
        <>
          {hidden ? <p role="note" className="m-0 text-xs text-warning-text">{t('documents.leftOut')}</p> : null}
          <MarkdownView content={content} reveal={reveal} onDoubleClick={onEdit} />
        </>
      )}
    </div>
  );
}
