import { useTranslation } from 'react-i18next';
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.mjs';
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.mjs';
import { cn } from '@/lib/utils';

const ARROW = 'absolute top-0 z-10 flex h-full w-7 items-center justify-center text-muted-foreground hover:text-strong';

export function EdgeArrows({ edges, nudge, inset = '' }: { edges: { left: boolean; right: boolean }; nudge: (direction: -1 | 1) => void; inset?: string }) {
  const { t } = useTranslation();
  return (
    <>
      {edges.left ? (
        <button type="button" tabIndex={-1} aria-label={t('common.scrollLeft')} onClick={() => nudge(-1)} className={cn(ARROW, inset, 'left-0 bg-gradient-to-r from-card via-card/90 to-transparent')}>
          <ChevronLeft className="size-4" aria-hidden />
        </button>
      ) : null}
      {edges.right ? (
        <button type="button" tabIndex={-1} aria-label={t('common.scrollRight')} onClick={() => nudge(1)} className={cn(ARROW, inset, 'right-0 bg-gradient-to-l from-card via-card/90 to-transparent')}>
          <ChevronRight className="size-4" aria-hidden />
        </button>
      ) : null}
    </>
  );
}
