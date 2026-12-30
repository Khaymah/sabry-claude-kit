import { Outlet, useLocation } from 'react-router-dom';
import { Suspense, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Menu from 'lucide-react/dist/esm/icons/menu.mjs';
import { motionOff } from '@/lib/motion';
import { useFocusRescue } from '@/hooks/useFocusRescue';
import { SheetStackProvider } from '@/components/sheet';
import { RouteErrorBoundary } from '@/components/shared/RouteErrorBoundary';
import { PageHeader } from '@/components/page';
import { routePageSkeleton, type RouteSkeletonMap } from '@/components/skeleton';
import { Sidebar, type SidebarProps } from './Sidebar';

export interface RouteMeta {
  titleKey: string;
  sectionKey?: string;
}

export interface DashboardLayoutProps {
  sidebar: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose' | 'folded' | 'onExpand'>;
  resolveMeta: (pathname: string) => RouteMeta;
  skeletons?: RouteSkeletonMap;
  topBarEnd?: ReactNode;
  desktopBar?: ReactNode;
  guard?: (children: ReactNode) => ReactNode;
}

function startEdge(el: HTMLElement): number {
  const box = el.getBoundingClientRect();
  return getComputedStyle(el).direction === 'rtl' ? box.right : box.left;
}

const railOf = (column: HTMLElement) => column.parentElement!.querySelector<HTMLElement>('aside')!;

const FOLD_KEY = 'app.sidebarFolded';
function savedFold(): boolean {
  try {
    const saved = localStorage.getItem(FOLD_KEY);
    if (saved) return saved === 'true';
  } catch {
    void 0;
  }
  return window.innerWidth < 1024;
}

export function DashboardLayout({ sidebar, resolveMeta, skeletons, topBarEnd, desktopBar, guard }: DashboardLayoutProps) {
  useFocusRescue();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { t } = useTranslation();
  const { pathname } = useLocation();

  const meta = resolveMeta(pathname);
  const title = t(meta.titleKey);

  const mainRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [pathname]);

  const columnRef = useRef<HTMLDivElement | null>(null);
  const startRef = useRef<{ edge: number; width: number } | null>(null);
  const [folded, setFolded] = useState(savedFold);
  const fold = useCallback((next: boolean) => {
    startRef.current = columnRef.current ? { edge: startEdge(columnRef.current), width: railOf(columnRef.current).offsetWidth } : null;
    setFolded(next);
    try {
      localStorage.setItem(FOLD_KEY, String(next));
    } catch {
      void 0;
    }
  }, []);
  useLayoutEffect(() => {
    const column = columnRef.current;
    const before = startRef.current;
    startRef.current = null;
    if (!column || before === null || motionOff()) return;
    const rail = railOf(column);
    [column, rail].forEach((el) => el.getAnimations().forEach((x) => x.cancel()));
    const timing = { duration: 300, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' };
    column.animate([{ transform: `translateX(${before.edge - startEdge(column)}px)` }, { transform: 'none' }], timing);
    rail.animate([{ width: `${before.width}px` }, { width: `${rail.offsetWidth}px` }], timing);
  }, [folded]);

  const expand = useCallback(() => fold(false), [fold]);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const page = (
    <RouteErrorBoundary key={pathname} area="page">
      <Suspense fallback={routePageSkeleton(pathname, skeletons)}>
        <div className="page-view flex min-h-0 flex-1 flex-col">
          <Outlet />
        </div>
      </Suspense>
    </RouteErrorBoundary>
  );

  return (
    <SheetStackProvider>
      <div className="flex h-dvh overflow-hidden bg-background">
        <RouteErrorBoundary fallback={null}>
          <Sidebar {...sidebar} mobileOpen={sidebarOpen} onMobileClose={closeSidebar} folded={folded} onExpand={expand} />
        </RouteErrorBoundary>

        <div ref={columnRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 items-center gap-1.5 border-b border-border bg-sidebar px-2 pb-1 pt-[calc(0.25rem+env(safe-area-inset-top))] md:hidden">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label={t('nav.openMenu')}
              aria-expanded={sidebarOpen}
              className="flex size-11 items-center justify-center rounded-xl text-foreground hover:bg-accent"
            >
              <Menu className="size-5" aria-hidden />
            </button>
            <span className="min-w-0 flex-1 truncate text-start text-base font-semibold text-strong">{title}</span>
            {topBarEnd}
          </header>

          {desktopBar ? (
            <div className="hidden shrink-0 items-center gap-2 border-b border-border bg-sidebar px-2.5 py-1.5 md:flex">
              <button type="button" onClick={() => fold(!folded)} aria-label={t(folded ? 'nav.expandMenu' : 'nav.collapseMenu')} title={t(folded ? 'nav.expandMenu' : 'nav.collapseMenu')} aria-expanded={!folded} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-strong">
                <Menu className="size-[18px]" aria-hidden />
              </button>
              <span aria-hidden className="min-w-0 truncate text-[15px] font-semibold text-strong">{title}</span>
              {desktopBar}
            </div>
          ) : null}
          <main ref={mainRef} data-focus-fallback tabIndex={-1} className="scroll-mobile min-h-0 min-w-0 flex-1 overflow-y-auto outline-none [scrollbar-gutter:stable]">
            <div className="fill-scope flex min-h-full w-full min-w-0 flex-col gap-2.5 px-2 pt-2.5 after:block after:h-2.5 after:shrink-0 md:ps-4 md:pe-2.5 md:pt-3.5 [&:has(.table-region)]:h-full">
              <PageHeader title={title} />
              {guard ? guard(page) : page}
            </div>
          </main>
        </div>
      </div>
    </SheetStackProvider>
  );
}
