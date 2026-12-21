import { Outlet, useLocation } from 'react-router-dom';
import { Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Menu from 'lucide-react/dist/esm/icons/menu.mjs';
import { useFocusRescue } from '@/hooks/useFocusRescue';
import { SheetStackProvider } from '@/components/sheet';
import { RouteErrorBoundary } from '@/components/shared/RouteErrorBoundary';
import { PageHeader, PageHeaderContext } from '@/components/page';
import { routePageSkeleton, type RouteSkeletonMap } from '@/components/skeleton';
import { Sidebar, type SidebarProps } from './Sidebar';

export interface RouteMeta {
  titleKey: string;
  sectionKey?: string;
  descriptionKey?: string;
}

export interface DashboardLayoutProps {
  sidebar: Omit<SidebarProps, 'mobileOpen' | 'onMobileClose'>;
  resolveMeta: (pathname: string) => RouteMeta;
  skeletons?: RouteSkeletonMap;
  topBarEnd?: ReactNode;
  guard?: (children: ReactNode) => ReactNode;
}

export function DashboardLayout({ sidebar, resolveMeta, skeletons, topBarEnd, guard }: DashboardLayoutProps) {
  useFocusRescue();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const { t } = useTranslation();
  const { pathname } = useLocation();

  const meta = resolveMeta(pathname);
  const title = t(meta.titleKey);
  const breadcrumb = useMemo(() => {
    if (!meta.sectionKey) return undefined;
    const section = t(meta.sectionKey);
    return section === title ? [title] : [section, title];
  }, [meta.sectionKey, title, t]);
  const subtitle = description ?? (meta.descriptionKey ? t(meta.descriptionKey) : undefined);

  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const headerValue = useMemo(() => ({ actionsHost, setDescription }), [actionsHost]);
  const page = (
    <RouteErrorBoundary key={pathname}>
      <Suspense fallback={routePageSkeleton(pathname, skeletons)}>
        <Outlet />
      </Suspense>
    </RouteErrorBoundary>
  );

  return (
    <SheetStackProvider>
      <div className="flex h-dvh overflow-hidden bg-background">
        <RouteErrorBoundary fallback={null}>
          <Sidebar {...sidebar} mobileOpen={sidebarOpen} onMobileClose={closeSidebar} />
        </RouteErrorBoundary>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 items-center gap-1.5 border-b border-border bg-sidebar px-2 py-1.75 md:hidden">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label={t('nav.openMenu')}
              aria-expanded={sidebarOpen}
              className="flex size-11 items-center justify-center rounded-xl border border-input text-foreground hover:bg-accent"
            >
              <Menu className="size-5" aria-hidden />
            </button>
            <div className="flex size-9 items-center justify-center rounded-[11px] bg-primary text-sm font-bold text-primary-foreground" aria-hidden>
              {sidebar.brand.monogram}
            </div>
            <span className="min-w-0 flex-1 truncate text-start text-base font-semibold text-strong">{title}</span>
            {topBarEnd}
          </header>

          <main data-focus-fallback tabIndex={-1} className="scroll-mobile min-h-0 min-w-0 flex-1 overflow-y-auto outline-none">
            <div className="fill-scope flex min-h-full w-full min-w-0 flex-col gap-2.5 px-2 pt-2.5 after:block after:h-2.5 after:shrink-0 md:px-4 md:pt-3.5 [&:has(.table-region)]:h-full">
              <PageHeaderContext.Provider value={headerValue}>
                <PageHeader breadcrumb={breadcrumb} title={title} description={subtitle} actionsRef={setActionsHost} />
                {guard ? guard(page) : page}
              </PageHeaderContext.Provider>
            </div>
          </main>
        </div>
      </div>
    </SheetStackProvider>
  );
}
