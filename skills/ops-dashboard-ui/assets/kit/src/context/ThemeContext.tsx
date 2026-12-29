import { useMemo, type ReactNode } from 'react';
import { revealTheme, type RevealOrigin } from '@/lib/themeReveal';
import { setPreference, usePreferences } from '@/preferences/preferences';
import { ThemeContext, type ColorMode } from './theme-context';

export function ThemeProvider({ children }: { children: ReactNode }) {
  const mode = usePreferences().mode as ColorMode;
  const value = useMemo(
    () => ({
      mode,
      setMode: (next: ColorMode) => setPreference('mode', next),
      toggle: (origin?: RevealOrigin) => revealTheme(() => setPreference('mode', mode === 'dark' ? 'light' : 'dark'), origin),
    }),
    [mode],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
