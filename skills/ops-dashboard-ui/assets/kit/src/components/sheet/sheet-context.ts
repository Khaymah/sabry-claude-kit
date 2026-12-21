import { createContext, useContext, type ReactNode } from 'react';

export type SheetPhase = 'enter' | 'in' | 'leave';

export interface SheetEntry {
  id: string;
  phase: SheetPhase;
}

export interface SheetHandlers {
  onClose: () => void;
  dismissible: boolean;
}

export interface SheetStackContextValue {
  entries: ReadonlyArray<SheetEntry>;
  host: HTMLElement | null;
  register: (id: string, handlers: SheetHandlers) => void;
  open: (id: string) => void;
  close: (id: string) => void;
  remove: (id: string) => void;
}

export const SheetStackContext = createContext<SheetStackContextValue | null>(null);

export interface ImperativeSheet {
  key: string;
  title: string;
  description?: string;
  content: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}

export interface SheetStackApi {
  depth: number;
  show: (sheet: ImperativeSheet) => void;
  back: () => void;
  closeAll: () => void;
}

export const SheetStackApiContext = createContext<SheetStackApi>({
  depth: 0,
  show: () => undefined,
  back: () => undefined,
  closeAll: () => undefined,
});

export function useSheetStack(): SheetStackApi {
  return useContext(SheetStackApiContext);
}

export function sheetPanelId(id: string): string {
  return `sheet-${id}`;
}
