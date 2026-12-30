import { createContext } from 'react';
import type { RowAction } from './RowActionsMenu';

export const RowExtraActions = createContext<RowAction[]>([]);
