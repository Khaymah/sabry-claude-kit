type Prefs = Record<string, string>;
type Choice = { id: string; options: Array<{ value: string }> };

export function keepValid(saved: unknown, choices: Choice[]): Prefs {
  if (!saved || typeof saved !== 'object') return {};
  return Object.fromEntries(Object.entries(saved as Prefs).filter(([id, value]) => choices.find((c) => c.id === id)?.options.some((o) => o.value === value)));
}

export function resetOnly(prefs: Prefs, defaults: Prefs, ids: string[]): Prefs {
  return { ...prefs, ...Object.fromEntries(ids.map((id) => [id, defaults[id]!])) };
}
