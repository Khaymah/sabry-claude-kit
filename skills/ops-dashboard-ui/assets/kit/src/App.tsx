import { lazy, useState } from 'react';
import { Route, Routes } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Toaster } from 'sonner';
import { BRAND, NAV_SECTIONS, ROUTE_SKELETONS, resolveRouteMeta } from '@/app/nav';
import { DashboardLayout, RailFooter, ShellFooter, TopBar, type ShellUser } from '@/components/layout';
import { GlobalTooltip } from '@/components/shared/GlobalTooltip';
import { ThemeProvider } from '@/context/ThemeContext';
import { useTheme } from '@/context/useTheme';
import { usePhone } from '@/hooks/usePhone';
import { SettingsSheet, usePreferences } from '@/preferences';

const OverviewPage = lazy(() => import('@/pages/overview'));
const RecordsPage = lazy(() => import('@/pages/records'));

function ThemedToaster() {
  const { mode } = useTheme();
  const { i18n } = useTranslation();
  const phone = usePhone();
  const dir = i18n.dir();
  return <Toaster theme={mode} dir={dir} position={phone ? 'top-center' : dir === 'rtl' ? 'bottom-right' : 'bottom-left'} richColors style={{ zIndex: 99999 }} />;
}

function Shell() {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const queryClient = useQueryClient();
  const [settings, setSettings] = useState(false);
  const user: ShellUser = { name: t('app.user'), role: t('app.userRole') };
  const actions = { user, onSettings: () => setSettings(true), onLogout: () => undefined };
  return (
    <Routes>
      <Route
        element={
          <DashboardLayout
            sidebar={{
              brand: BRAND,
              sections: NAV_SECTIONS,
              user: null,
              onLogout: actions.onLogout,
              foldable: prefs.menu === 'fold',
              footer: <ShellFooter {...actions} />,
              railFooter: (expand) => <RailFooter {...actions} expand={expand} />,
            }}
            resolveMeta={resolveRouteMeta}
            skeletons={ROUTE_SKELETONS}
            desktopBar={<TopBar user={user} onUser={actions.onSettings} onRefresh={() => void queryClient.invalidateQueries()} />}
            guard={(page) => <>{page}<SettingsSheet open={settings} onClose={() => setSettings(false)} /></>}
          />
        }
      >
        <Route index element={<OverviewPage />} />
        <Route path="records" element={<RecordsPage />} />
        <Route path="*" element={<OverviewPage />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <Shell />
      <GlobalTooltip />
      <ThemedToaster />
    </ThemeProvider>
  );
}
