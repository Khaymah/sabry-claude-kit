import { createContext, type ReactNode } from 'react';

export type DraftState = '' | 'ready' | 'blocked';

export interface FilterSlot {
  count: number;
  open: () => void;
  section: (done?: () => void) => ReactNode;
  subscribe: (listener: () => void) => () => void;
  waiting: () => DraftState;
  apply: () => void;
  pills: ReadonlyArray<{ key: string; label: string; onRemove: () => void }>;
  clear: () => void;
  buttonOwner?: string;
  pillsOwner?: string;
  claimButton?: (id: string) => () => void;
  claimPills?: (id: string) => () => void;
}

export interface FilterReport {
  filters: (count: number, clear: () => void) => () => void;
  removed: (key: string | null) => void;
}

export const FilterSlotContext = createContext<FilterSlot | null>(null);
export const FilterReportContext = createContext<FilterReport | null>(null);
