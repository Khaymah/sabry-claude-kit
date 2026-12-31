import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChipGroup } from '@/components/filters';
import { DiffBlock } from './DiffBlock';
import { ReadableDiff } from './ReadableDiff';

export function DiffView({ lines, label, className }: { lines: string[]; label: string; className?: string }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'rendered' | 'raw'>('rendered');
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <ChipGroup<'rendered' | 'raw'>
        label={t('diff.view.label')}
        value={mode}
        onChange={setMode}
        options={[{ value: 'rendered', label: t('diff.view.rendered') }, { value: 'raw', label: t('diff.view.raw') }]}
        className="justify-end"
      />
      {mode === 'raw' ? <DiffBlock wrap lines={lines} label={label} className={className} /> : <ReadableDiff lines={lines} label={label} className={className} />}
    </div>
  );
}
