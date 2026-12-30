import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { ConnectionBar, ConnectionState } from '@/components/shared/Connection';
import { nothingToShow } from '@/lib/pageQueries';
import { retryNow, useConnection } from './connection';

function useNothingToShow() {
  const cache = useQueryClient().getQueryCache();
  const subscribe = useCallback((changed: () => void) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]);
  return useSyncExternalStore(subscribe, () => nothingToShow(cache.findAll({ type: 'active' })));
}

export function ConnectionFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { down, checking, missing } = useConnection();
  const nothing = useNothingToShow();
  const blank = down !== null && (missing || nothing);
  const State = blank ? ConnectionState : ConnectionBar;
  return (
    <>
      <p role="status" className="sr-only">{down ? `${t(`connection.${down}.title`)}. ${t(`connection.${down}.${blank ? 'page' : 'bar'}`)}` : ''}</p>
      {down ? <State down={down} checking={checking} onRetry={() => void retryNow()} /> : null}
      <div className="contents" style={blank ? { display: 'none' } : undefined}>{children}</div>
    </>
  );
}
