import { useTranslation } from 'react-i18next';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { cn } from '@/lib/utils';

export function ExpandButton({ open, name, controls, onClick }: { open: boolean; name: string; controls: string; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-prevent-row-click
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      aria-label={t('smart.rowSummary', { name })}
      onClick={(event) => { event.stopPropagation(); onClick(); }}
      className="flex size-6 shrink-0 max-md:size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-strong"
    >
      <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden />
    </button>
  );
}
