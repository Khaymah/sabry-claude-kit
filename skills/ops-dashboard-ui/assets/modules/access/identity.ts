export interface Known { id: string; email: string; phone: string; code: string; username?: string }
export type IdentifierKind = 'code' | 'phone' | 'email' | 'username';

const USERNAME = /^(?=.*[a-z])[a-z0-9][a-z0-9._]{2,29}$/;
const latin = (value: string) => value
  .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
const clean = (value: string) => latin(value).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim().toLowerCase();

export function identifierKind(value: string): IdentifierKind | null {
  const text = clean(value);
  if (!text) return null;
  if (text.includes('@')) return 'email';
  if (!/^[+\d\s()-]+$/.test(text)) return 'username';
  return text.replace(/\D/g, '').length > 7 ? 'phone' : 'code';
}

const phoneKey = (value: string) => value.replace(/\D/g, '').replace(/^0+/, '');
function samePhone(a: string, b: string): boolean {
  const [short, long] = [phoneKey(a), phoneKey(b)].sort((x, y) => x.length - y.length) as [string, string];
  return short.length >= 9 && long.endsWith(short);
}

export function findByIdentifier<T extends Known>(people: T[], value: string): T | undefined {
  const kind = identifierKind(value);
  const text = clean(value);
  if (kind === 'email') return people.find((p) => p.email.toLowerCase() === text);
  if (kind === 'username') return people.find((p) => p.username === text);
  if (kind === 'code') return people.find((p) => p.code === text.replace(/\D/g, ''));
  if (kind !== 'phone') return undefined;
  const owners = people.filter((p) => samePhone(p.phone, text));
  return owners.length === 1 ? owners[0] : undefined;
}

export function usernameProblem(people: Known[], value: string, self?: string): 'form' | 'taken' | null {
  const text = clean(value);
  if (!USERNAME.test(text)) return 'form';
  return people.some((p) => p.id !== self && p.username === text) ? 'taken' : null;
}

export function suggestUsername(people: Known[], email: string, self?: string): string {
  const base = clean(email.split('@')[0] ?? '').replace(/[^a-z0-9._]/g, '');
  if (!base) return '';
  return [base, ...Array.from({ length: 50 }, (_, i) => `${base}${i + 2}`)].find((name) => !usernameProblem(people, name, self)) ?? '';
}

export const passwordChecks = (value: string, again: string): Array<{ id: 'length' | 'mix' | 'same'; ok: boolean }> => [
  { id: 'length', ok: value.length >= 8 },
  { id: 'mix', ok: /\d/.test(latin(value)) && /\p{L}/u.test(value) },
  { id: 'same', ok: value.length > 0 && value === again },
];
