import { Suspense, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RouteErrorBoundary } from '@/components/shared/RouteErrorBoundary';
import { retryFailed } from '@/lib/failedLoads';
import { PersonFormSheet, PersonSheet } from './PersonSheets';
import type { SheetDef } from './module';
import { getConnection } from './connection';
import { MODULES } from './modules';
import { closeAllSheets, closeSheet, useSheets } from './sheets';

const DEFS: Record<string, SheetDef> = Object.assign({ person: { View: PersonSheet, views: 'person' }, personForm: { View: PersonFormSheet, edits: 'person' } }, ...MODULES.map((m) => m.sheets ?? {}));
const FRAMES = MODULES.flatMap((m) => (m.SheetFrame ? [m.SheetFrame] : []));

export function SheetHost() {
  const { pathname } = useLocation();
  const sheets = useSheets();
  const { t } = useTranslation();
  const unloaded = (key: number) => {
    closeSheet(key);
    retryFailed();
    toast.error(t('connection.notAvailable'), getConnection().down ? undefined : { action: { label: t('connection.reload'), onClick: () => window.location.reload() } });
  };
  useEffect(() => closeAllSheets, [pathname]);
  return sheets.map((sheet) => {
    const def = DEFS[sheet.kind];
    if (!def) return null;
    const view = <RouteErrorBoundary fallback={null} onError={() => unloaded(sheet.key)}><Suspense fallback={null}><def.View sheet={sheet} /></Suspense></RouteErrorBoundary>;
    return <div key={sheet.key} className="contents">{FRAMES.reduce((inside, Frame) => <Frame sheet={sheet} def={def}>{inside}</Frame>, view)}</div>;
  });
}
