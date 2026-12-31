import { retryLazy, type LoadedPage } from '@/lib/retryLazy';
import { MODULES } from './modules';

export const OverviewPage = retryLazy(() => import('@/pages/overview'));
export const RecordsPage = retryLazy(() => import('@/pages/records'));

export const MODULE_PAGES = MODULES.flatMap((m) => m.pages ?? []);

export const PAGES: Array<{ path: string; Component: LoadedPage<object> }> = [{ path: '/', Component: OverviewPage }, { path: '/records', Component: RecordsPage }, ...MODULE_PAGES];
