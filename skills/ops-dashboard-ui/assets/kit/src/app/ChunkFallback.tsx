import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConnectionState } from '@/components/shared/Connection';
import { EmptyState } from '@/components/page';
import { Button } from '@/components/ui/button';
import { markRetried, takeRetried } from '@/lib/failedLoads';
import { markMissing, reportFailure, retryNow, useConnection } from './connection';

export interface ChunkFallbackProps {
  area?: 'page' | 'part';
  onRetry: () => void;
  stale: ReactNode;
}

export function ChunkFallback({ area, onRetry, stale }: ChunkFallbackProps) {
  const { t } = useTranslation();
  const { down, checking } = useConnection();
  const [asked, setAsked] = useState(false);
  const wasDown = useRef(false);

  useEffect(() => {
    reportFailure(null);
    void retryNow().then(() => setAsked(true));
  }, []);

  useEffect(() => {
    if (area !== 'page') return;
    markMissing(true);
    return () => markMissing(false);
  }, [area]);

  useEffect(() => {
    if (down) {
      wasDown.current = true;
    } else if (wasDown.current) {
      wasDown.current = false;
      markRetried();
      onRetry();
    } else if (asked && !document.querySelector('.sheet-panel') && takeRetried()) {
      window.location.reload();
    }
  }, [down, asked, onRetry]);

  if (area === 'part') {
    return <EmptyState title={t('connection.notAvailable')} description={down ? t('connection.loadsBack') : undefined} action={!down && asked ? <Button type="button" size="sm" variant="outline" className="max-md:h-10" onClick={() => window.location.reload()}>{t('common.tryAgain')}</Button> : undefined} />;
  }
  if (down) {
    return area === 'page' ? null : <div className="flex min-h-[40dvh] flex-col justify-center"><ConnectionState down={down} checking={checking} onRetry={() => void retryNow()} /></div>;
  }
  return asked ? stale : null;
}
