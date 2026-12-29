import { toCsv, type Cell } from './csv';
import { toXlsx } from './xlsx';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function downloadTable(title: string, head: string[], rows: Cell[][], format: 'xlsx' | 'csv' = 'xlsx') {
  const rtl = document.documentElement.dir === 'rtl';
  const blob = format === 'csv' ? new Blob([toCsv(head, rows)], { type: 'text/csv;charset=utf-8' }) : new Blob([toXlsx(title, head, rows, rtl) as BlobPart], { type: XLSX });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${title.replace(/[\\/:*?"<>|]/g, ' ').trim()}-${new Date().toISOString().slice(0, 10)}.${format}`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
