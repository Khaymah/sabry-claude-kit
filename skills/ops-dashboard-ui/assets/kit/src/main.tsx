import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './i18n';
import './index.css';
import App from './App';
import { SmoothRouter } from './components/layout';
import { RouteErrorBoundary } from './components/shared/RouteErrorBoundary';
import { canCrossFade } from './lib/motion';
import { loadPreferences } from './preferences';

const USER_ID = 'demo';

document.documentElement.classList.toggle('cross-fade', canCrossFade);
loadPreferences(USER_ID);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <SmoothRouter>
        <RouteErrorBoundary>
          <App />
        </RouteErrorBoundary>
      </SmoothRouter>
    </QueryClientProvider>
  </StrictMode>,
);
