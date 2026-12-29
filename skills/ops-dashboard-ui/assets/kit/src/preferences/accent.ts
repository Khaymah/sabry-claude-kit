export interface AccentPreset {
  value: string;
  hex: string;
}

export const ACCENTS: AccentPreset[] = [
  { value: 'gold', hex: '#C8A24B' },
  { value: 'emerald', hex: '#0F766E' },
  { value: 'royal', hex: '#1E4FBF' },
  { value: 'sky', hex: '#0E7490' },
  { value: 'charcoal', hex: '#334155' },
  { value: 'orange', hex: '#C2410C' },
  { value: 'rose', hex: '#DB2777' },
  { value: 'lavender', hex: '#8B5CF6' },
  { value: 'fuchsia', hex: '#C026D3' },
  { value: 'coral', hex: '#F43F5E' },
  { value: 'rosegold', hex: '#B76E79' },
];

export const DEFAULT_ACCENT = ACCENTS[0]!.value;

const DARK_TEXT = '#16161C';
const SURFACE = { dark: '#22272D', light: '#FFFFFF' } as const;

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

export function mix(a: string, b: string, share: number): string {
  const other = channels(b);
  return `#${channels(a).map((c, i) => Math.round(c * share + other[i]! * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

function reach(hex: string, toward: string, passes: (color: string) => boolean): string {
  for (let share = 1; share > 0; share -= 0.04) {
    const color = mix(hex, toward, share);
    if (passes(color)) return color;
  }
  return toward;
}

export function accentTokens(hex: string, mode: 'dark' | 'light') {
  const toward = mode === 'dark' ? '#FFFFFF' : '#000000';
  const surface = SURFACE[mode];
  const readable = (color: string) => Math.max(contrast('#FFFFFF', color), contrast(DARK_TEXT, color)) >= 4.5;
  const accent = reach(hex, toward, (color) => contrast(color, surface) >= 2.2 && readable(color));
  const onAccent = contrast('#FFFFFF', accent) >= 4.5 ? '#FFFFFF' : DARK_TEXT;
  const ink = reach(hex, toward, (color) => contrast(color, mix(accent, surface, 0.18)) >= 4.6);
  return { accent, onAccent, ink };
}

const VARS = ['--p10-accent', '--p10-accent-ink', '--p10-on-accent', '--aurora', '--aurora-card'];

export function applyAccent(value: string, mode: 'dark' | 'light') {
  const root = document.documentElement.style;
  const preset = ACCENTS.find((a) => a.value === value);
  if (!preset || preset.value === DEFAULT_ACCENT) {
    VARS.forEach((name) => root.removeProperty(name));
    return;
  }
  const t = accentTokens(preset.hex, mode);
  const tint = (share: number) => mix(preset.hex, '#FFFFFF', share);
  root.setProperty('--p10-accent', t.accent);
  root.setProperty('--p10-accent-ink', t.ink);
  root.setProperty('--p10-on-accent', t.onAccent);
  root.setProperty('--aurora', `linear-gradient(270deg, ${tint(0.52)} 0%, ${tint(0.22)} 55%, ${tint(0.45)} 100%)`);
  root.setProperty('--aurora-card', `linear-gradient(245deg, ${tint(0.5)} 0%, ${tint(0.2)} 26%, #FFFFFF 48%, ${tint(0.05)} 70%, ${tint(0.25)} 100%)`);
}
