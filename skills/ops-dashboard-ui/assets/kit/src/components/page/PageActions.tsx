import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PageHeaderContext } from './page-header-context';

export function PageActions({ children }: { children: ReactNode }) {
  const { actionsHost } = useContext(PageHeaderContext);
  if (!actionsHost) return null;
  return createPortal(children, actionsHost);
}
