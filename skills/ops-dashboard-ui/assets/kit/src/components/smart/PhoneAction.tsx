import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePhone } from '@/hooks/usePhone';

export function PhoneAction({ children }: { children: ReactNode }) {
  const phone = usePhone();
  return phone ? createPortal(<div className="phone-action">{children}</div>, document.body) : <>{children}</>;
}
