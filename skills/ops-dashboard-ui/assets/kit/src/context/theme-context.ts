import { createContext } from 'react';
import type { RevealOrigin } from '@/lib/themeReveal';

export type ColorMode = 'light' | 'dark';

export type ThemeContextValue = {
  mode: ColorMode;
  setMode: (m: ColorMode) => void;
  toggle: (origin?: RevealOrigin) => void;
};

export const ThemeContext = createContext<ThemeContextValue | null>(null);
