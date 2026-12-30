export const latinDigits = (value: string) => value.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

export function parseNumber(value: string): number | null {
  const text = latinDigits(value).replace(/[\s\u066c\u061c\u200e\u200f\u2066-\u2069]/g, '').replace(/\u2212/g, '-').replace(/\u066b/g, '.').replace(/%$/, '');
  const clean = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text) ? text.replaceAll(',', '') : text;
  return /^-?\d+(\.\d+)?$/.test(clean) ? Number(clean) : null;
}

export function cleanPhone(value: string): string | null {
  const raw = latinDigits(value).trim();
  if (/\d\.?\d*e\+?\d+/i.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? `${raw.startsWith('+') ? '+' : ''}${digits}` : null;
}
