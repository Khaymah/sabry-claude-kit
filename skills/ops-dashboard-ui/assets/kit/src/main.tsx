import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './i18n';
import './index.css';
import 'sonner/dist/styles.css';
import App from './App';
import { watchConnection } from './app/connection';
import { me } from './app/directory';
import { probeServer, startDemoConnection } from './app/mockServer';
import { SmoothRouter } from './components/layout';
import { RouteErrorBoundary } from './components/shared/RouteErrorBoundary';
import { canCrossFade } from './lib/motion';
import { loadPreferences } from './preferences';

document.documentElement.classList.toggle('cross-fade', canCrossFade);
loadPreferences(me().id);

const { BASE_URL } = import.meta.env;
const basename = BASE_URL.startsWith('/') ? BASE_URL.replace(/\/$/, '') : undefined;

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false }, mutations: { networkMode: 'always' } } });
watchConnection(probeServer, () => void queryClient.invalidateQueries());
startDemoConnection();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <SmoothRouter basename={basename}>
        <RouteErrorBoundary>
          <App />
        </RouteErrorBoundary>
      </SmoothRouter>
    </QueryClientProvider>
  </StrictMode>,
);
