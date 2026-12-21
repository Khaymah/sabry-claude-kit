import { createContext } from 'react';

export type ColorMode = 'light' | 'dark';

export type ThemeContextValue = {
  mode: ColorMode;
  setMode: (m: ColorMode) => void;
  toggle: () => void;
};

export const ThemeContext = createContext<ThemeContextValue | null>(null);
