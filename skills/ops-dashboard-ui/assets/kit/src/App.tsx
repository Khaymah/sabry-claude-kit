import { Suspense, useState, type ReactNode } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Toaster } from 'sonner';
import { ConnectionFrame } from '@/app/ConnectionFrame';
import { NewBuildNotice } from '@/app/NewBuildNotice';
import { SheetHost } from '@/app/SheetHost';
import { useAccess } from '@/app/access';
import { useBadges } from '@/app/badges';
import { useMe } from '@/app/directory';
import { MODULES } from '@/app/modules';
import { BRAND, NAV_SECTIONS, ROUTE_SKELETONS, pageIdOf, resolveRouteMeta } from '@/app/nav';
import { signOut } from '@/app/session';
import { DashboardLayout, RailFooter, ShellFooter, TopBar, type ShellUser } from '@/components/layout';
import { EmptyState } from '@/components/page';
import { GlobalTooltip } from '@/components/shared/GlobalTooltip';
import { ThemeProvider } from '@/context/ThemeContext';
import { useTheme } from '@/context/useTheme';
import { usePhone } from '@/hooks/usePhone';
import { retryLazy } from '@/lib/retryLazy';
import { SettingsSheet, usePreferences } from '@/preferences';

const OverviewPage = retryLazy(() => import('@/pages/overview'));
const RecordsPage = retryLazy(() => import('@/pages/records'));

function ThemedToaster() {
  const { mode } = useTheme();
  const { i18n } = useTranslation();
  const phone = usePhone();
  const dir = i18n.dir();
  return <Toaster theme={mode} dir={dir} position={phone ? 'top-center' : dir === 'rtl' ? 'bottom-right' : 'bottom-left'} richColors style={{ zIndex: 99999 }} />;
}

const PAGES = MODULES.flatMap((m) => m.pages ?? []);
const BARS = MODULES.flatMap((m) => (m.TopBar ? [m.TopBar] : []));
const OVERLAYS = MODULES.flatMap((m) => (m.Overlay ? [m.Overlay] : []));
const ACCOUNTS = MODULES.flatMap((m) => (m.Account ? [m.Account] : []));
const GATES = MODULES.flatMap((m) => (m.Gate ? [m.Gate] : []));

function Guarded({ page }: { page: ReactNode }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const { sees } = useAccess();
  return sees(pageIdOf(pathname)) ? page : <EmptyState title={t('app.noAccess')} description={t('app.noAccessHint')} className="my-auto" />;
}

function Shell() {
  const prefs = usePreferences();
  const person = useMe();
  const phone = usePhone();
  const badges = useBadges();
  const { sees } = useAccess();
  const queryClient = useQueryClient();
  const [settings, setSettings] = useState(false);
  const user: ShellUser = { name: person.name, role: person.title };
  const actions = { user, onSettings: () => setSettings(true), onLogout: () => signOut('signedOut') };
  const sections = NAV_SECTIONS.map((s) => ({ ...s, items: s.items.filter((item) => sees(item.id)) })).filter((s) => s.items.length);
  const bars = BARS.map((Bar, i) => <Suspense key={i} fallback={null}><Bar /></Suspense>);
  return (
    <Routes>
      <Route
        element={
          <DashboardLayout
            sidebar={{
              brand: BRAND,
              sections,
              badges,
              user: null,
              onLogout: actions.onLogout,
              foldable: prefs.menu === 'fold',
              footer: <ShellFooter {...actions} />,
              railFooter: (expand) => <RailFooter {...actions} expand={expand} />,
            }}
            resolveMeta={resolveRouteMeta}
            skeletons={ROUTE_SKELETONS}
            topBarEnd={phone ? bars : null}
            desktopBar={<TopBar user={user} onUser={actions.onSettings} onRefresh={() => void queryClient.invalidateQueries()}>{phone ? null : bars}</TopBar>}
            guard={(page) => (
              <>
                <ConnectionFrame>
                  <Guarded page={page} />
                </ConnectionFrame>
                {OVERLAYS.map((Overlay, i) => <Suspense key={i} fallback={null}><Overlay /></Suspense>)}
                <SheetHost />
                <SettingsSheet open={settings} onClose={() => setSettings(false)} account={ACCOUNTS.length ? ACCOUNTS.map((Account, i) => <Suspense key={i} fallback={null}><Account /></Suspense>) : undefined} />
              </>
            )}
          />
        }
      >
        <Route index element={<OverviewPage />} />
        <Route path="records" element={<RecordsPage />} />
        {PAGES.map(({ id, path, Component }) => <Route key={id} path={path.slice(1)} element={<Component />} />)}
        <Route path="*" element={<OverviewPage />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      {GATES.reduce((inside, Gate) => <Gate>{inside}</Gate>, <Shell />)}
      <GlobalTooltip />
      <NewBuildNotice />
      <ThemedToaster />
    </ThemeProvider>
  );
}
