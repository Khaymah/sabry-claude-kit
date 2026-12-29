import { useTranslation } from 'react-i18next';
import { useNow } from '@/lib/useNow';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');

export function Countdown({ to }: { to: number }) {
  const { t } = useTranslation();
  const left = to - useNow();
  const total = Math.floor(Math.abs(left) / 1000);
  const days = Math.floor(total / 86_400);
  const clock = days ? t('ops.days', { count: days }) : `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  return (
    <span data-badge className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-medium tabular-nums', left < 0 ? 'bg-danger-soft text-danger-text' : left < 3_600_000 ? 'bg-warning-soft text-warning-text' : 'bg-muted text-muted-foreground')}>
      {left < 0 ? t('ops.late') : null}<bdi>{clock}</bdi>
    </span>
  );
}
