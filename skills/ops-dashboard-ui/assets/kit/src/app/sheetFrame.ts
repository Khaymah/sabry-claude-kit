import { createContext, type ReactNode } from 'react';

export interface SheetFrameState {
  locked: boolean;
  banner?: ReactNode;
  peers?: ReactNode;
}

export const SheetFrameContext = createContext<SheetFrameState>({ locked: false });
