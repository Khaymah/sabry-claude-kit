import { lazy, Suspense, type ReactNode } from 'react';
import { useSecurity } from './store';

const Gate = lazy(() => import('./Gate'));

export function AccessGate({ children }: { children: ReactNode }) {
  const { gate } = useSecurity();
  return gate ? <Suspense fallback={null}><Gate gate={gate} /></Suspense> : children;
}
