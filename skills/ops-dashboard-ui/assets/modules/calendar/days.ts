export const dayStart = (at: number) => new Date(at).setHours(0, 0, 0, 0);
export const addDays = (at: number, n: number) => {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
};

export function monthCells(year: number, month: number, firstDay: number): number[] {
  const offset = (new Date(year, month, 1).getDay() - firstDay + 7) % 7;
  const cells = Math.ceil((offset + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  return Array.from({ length: cells }, (_, i) => new Date(year, month, 1 - offset + i).getTime());
}

const pad = (n: number) => String(n).padStart(2, '0');
export const inputDate = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const inputTime = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
