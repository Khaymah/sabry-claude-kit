import { createContext } from 'react';

export interface PageHeaderContextValue {
  actionsHost: HTMLElement | null;
  setDescription: (text: string | null) => void;
}

export const PageHeaderContext = createContext<PageHeaderContextValue>({
  actionsHost: null,
  setDescription: () => undefined,
});
