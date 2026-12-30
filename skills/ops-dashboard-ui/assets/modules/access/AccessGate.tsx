import type { ReactNode } from 'react';
import Gate from './Gate';
import { useSecurity } from './store';

export function AccessGate({ children }: { children: ReactNode }) {
  const { gate } = useSecurity();
  return gate ? <Gate gate={gate} /> : children;
}
