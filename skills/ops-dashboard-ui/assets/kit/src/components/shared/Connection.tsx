import { useTranslation } from 'react-i18next';
import CloudOff from 'lucide-react/dist/esm/icons/cloud-off.mjs';
import WifiOff from 'lucide-react/dist/esm/icons/wifi-off.mjs';
import { EmptyState } from '@/components/page';
import { Button } from '@/components/ui/button';
import type { Down } from '@/lib/outcome';

export interface ConnectionProps {
  down: Down;
  checking: boolean;
  onRetry: () => void;
}

const ICONS = { offline: WifiOff, unreachable: CloudOff };

function Retry({ checking, onRetry }: Pick<ConnectionProps, 'checking' | 'onRetry'>) {
  const { t } = useTranslation();
  return <Button type="button" size="sm" variant="outline" className="shrink-0 aria-disabled:opacity-50 max-md:h-10" aria-disabled={checking || undefined} onClick={() => { if (!checking) onRetry(); }}>{t(checking ? 'connection.checking' : 'connection.retry')}</Button>;
}

export function ConnectionBar({ down, checking, onRetry }: ConnectionProps) {
  const { t } = useTranslation();
  const Icon = ICONS[down];
  return (
    <div data-connection={down} className="notice-enter flex shrink-0 items-center gap-1.5 rounded-xl bg-warning-soft px-2.5 py-1.5 text-[13px] text-warning-text">
      <Icon className="size-4 shrink-0" aria-hidden />
      <p className="m-0 min-w-0 flex-1">
        <span className="font-semibold">{t(`connection.${down}.title`)}</span> · {t(`connection.${down}.bar`)}
      </p>
      <Retry checking={checking} onRetry={onRetry} />
    </div>
  );
}

export function ConnectionState({ down, checking, onRetry }: ConnectionProps) {
  const { t } = useTranslation();
  const Icon = ICONS[down];
  return (
    <div data-connection={down} data-connection-page className="my-auto">
      <EmptyState icon={<Icon className="size-5" aria-hidden />} title={t(`connection.${down}.title`)} description={t(`connection.${down}.page`)} action={<Retry checking={checking} onRetry={onRetry} />} />
    </div>
  );
}
