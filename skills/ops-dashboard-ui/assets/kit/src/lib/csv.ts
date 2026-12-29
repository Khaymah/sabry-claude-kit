export type Cell = string | number | Date | null | undefined;

const RISKY = /^[=+\-@\t\r]/;
const PHONE = /^\+\d[\d ]*$/;

const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function csvCell(value: Cell): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return stamp(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const safe = RISKY.test(value) && !PHONE.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const toCsv = (head: string[], rows: Cell[][]) => `\ufeff${[head, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
