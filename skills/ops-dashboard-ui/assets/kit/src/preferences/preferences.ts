import { useSyncExternalStore } from 'react';
import { readSaved, setStorageOwner, writeSaved } from '@/lib/userStorage';
import { ACCENTS, applyAccent } from './accent';
import { keepValid, resetOnly } from './preferenceRules';

export const PREFERENCES = {
  accent: ACCENTS.map((a) => a.value),
  mode: ['dark', 'light'],
  glow: ['on', 'off'],
  font: ['alexandria', 'plex'],
  density: ['compact', 'roomy'],
  menu: ['open', 'fold'],
  motion: ['on', 'off'],
  layers: ['close', 'wide'],
  width: ['md', 'lg', 'xl'],
  profile: ['tabs', 'long'],
} as const;

export type PreferenceId = keyof typeof PREFERENCES;
export type Preferences = Record<PreferenceId, string>;

const IDS = Object.keys(PREFERENCES) as PreferenceId[];
const CHOICES = IDS.map((id) => ({ id, options: PREFERENCES[id].map((value) => ({ value })) }));
const DEFAULTS = { ...Object.fromEntries(IDS.map((id) => [id, PREFERENCES[id][0]!])), width: 'lg' } as Preferences;
const MODE_KEY = 'app.colorMode';
const NAME = 'preferences';

let state = DEFAULTS;
const listeners = new Set<() => void>();

function publish() {
  const root = document.documentElement;
  for (const id of IDS) root.dataset[`d${id[0]!.toUpperCase()}${id.slice(1)}`] = state[id];
  root.classList.toggle('light', state.mode === 'light');
  applyAccent(state.accent, state.mode as 'dark' | 'light');
  listeners.forEach((fn) => fn());
}

function commit(next: Preferences) {
  state = next;
  writeSaved(NAME, state);
  try {
    localStorage.setItem(MODE_KEY, state.mode);
  } catch {
    void 0;
  }
  publish();
}

export function loadPreferences(user: string) {
  setStorageOwner(user);
  state = { ...DEFAULTS, ...keepValid(readSaved(NAME), CHOICES) } as Preferences;
  publish();
}

export const setPreference = (id: PreferenceId, value: string) => commit({ ...state, [id]: value });
export const restorePreferences = (prefs: Preferences) => commit(prefs);
export const resetPreferences = (ids: PreferenceId[]) => commit(resetOnly(state, DEFAULTS, ids) as Preferences);
export const isDefault = (prefs: Preferences, ids: PreferenceId[]) => ids.every((id) => prefs[id] === DEFAULTS[id]);

export function usePreferences(): Preferences {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => state);
}
