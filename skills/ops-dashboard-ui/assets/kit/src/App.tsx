import { lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import { Toaster } from 'sonner';
import { GlobalTooltip } from '@/components/shared/GlobalTooltip';
import { DashboardLayout } from '@/components/layout';
import { ThemeProvider } from '@/context/ThemeContext';
import { useTheme } from '@/context/useTheme';
import { NAV_SECTIONS, BRAND, resolveRouteMeta, ROUTE_SKELETONS } from '@/app/nav';

const OverviewPage = lazy(() => import('@/pages/overview'));
const RecordsPage = lazy(() => import('@/pages/records'));

function ThemedToaster() {
  const { mode } = useTheme();
  return <Toaster theme={mode} position="top-center" richColors style={{ zIndex: 99999 }} />;
}

export default function App() {
  return (
    <ThemeProvider>
      <Routes>
        <Route
          element={
            <DashboardLayout
              sidebar={{ brand: BRAND, sections: NAV_SECTIONS, user: { name: 'Admin', role: 'Owner' }, onLogout: () => undefined }}
              resolveMeta={resolveRouteMeta}
              skeletons={ROUTE_SKELETONS}
            />
          }
        >
          <Route index element={<OverviewPage />} />
          <Route path="records" element={<RecordsPage />} />
          <Route path="*" element={<OverviewPage />} />
        </Route>
      </Routes>
      <GlobalTooltip />
      <ThemedToaster />
    </ThemeProvider>
  );
}
