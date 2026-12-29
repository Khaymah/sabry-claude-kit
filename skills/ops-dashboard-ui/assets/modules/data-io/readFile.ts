export interface ImportRow { line: number; values: Record<string, string>; problems: string[]; twin: string | null; action: 'add' | 'skip' | 'again' }

export function parseCsv(source: string): string[][] {
  const body = source.replace(/^\ufeff/, '');
  const firstLine = body.slice(0, body.search(/[\r\n]|$/));
  const mark = ['\t', ';', ','].map((x) => [x, firstLine.split(x).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (body[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === mark) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i += 1;
      rows.push([...row, cell]);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}

export function readText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1256').decode(bytes);
  }
}

const plain = (value: string) => value.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[^\p{L}\p{N}]/gu, '');

export interface MapField { id: string; label: string; names: string[] }

export function guessMap(head: string[], fields: MapField[]): Record<string, number> {
  const taken = new Set<number>();
  const map: Record<string, number> = {};
  for (const exact of [true, false]) {
    for (const f of fields) {
      if (f.id in map) continue;
      const names = [f.label, ...f.names].map(plain);
      const at = head.findIndex((h, i) => !taken.has(i) && plain(h) !== '' && names.some((n) => (exact ? plain(h) === n : plain(h).includes(n))));
      if (at < 0) continue;
      map[f.id] = at;
      taken.add(at);
    }
  }
  return map;
}

export function mapByNames(head: string[], names: Record<string, string>): Record<string, number> {
  return Object.fromEntries(Object.entries(names).map(([field, name]) => [field, head.findIndex((h) => plain(h) === plain(name))]).filter(([, at]) => (at as number) >= 0));
}

const LIMIT = 50_000_000;

async function inflate(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.length;
    if (size > LIMIT) throw new Error('too big');
    out += decoder.decode(value, { stream: true });
  }
}

export async function unzip(file: Uint8Array<ArrayBuffer>, wanted: (name: string) => boolean): Promise<Map<string, string>> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let end = file.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('not a zip');
  const out = new Map<string, string>();
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i -= 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('broken zip');
    const [method, size, name, extra, comment, local] = [view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)];
    const path = new TextDecoder().decode(file.subarray(at + 46, at + 46 + name));
    if (wanted(path)) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = file.slice(start, start + size);
      out.set(path, method === 0 ? new TextDecoder().decode(data) : await inflate(data));
    }
    at += 46 + name + extra + comment;
  }
  return out;
}

const textOf = (xml: string) => xml.replace(/<rPh[\s\S]*?<\/rPh>/g, '').match(/<t[^>]*>([\s\S]*?)<\/t>/g)?.map((t) => t.replace(/<[^>]+>/g, '')).join('') ?? '';
const decode = (value: string) => value.replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
const columnOf = (ref: string) => Array.from(ref.replace(/\d+/g, '')).reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 64, 0) - 1;
const digits = (value: string) => (/^-?\d+(\.\d+)?E\+?\d+$/i.test(value) ? BigInt(Math.round(Number(value))).toString() : value);

export function readSheet(sheet: string, strings: string): string[][] {
  const shared = (strings.match(/<si>[\s\S]*?<\/si>|<si\/>/g) ?? []).map((x) => decode(textOf(x)));
  return (sheet.match(/<row[^>]*>[\s\S]*?<\/row>/g) ?? []).map((row) => {
    const cells: string[] = [];
    for (const [, attrs, body = ''] of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs!)?.[1];
      const at = ref ? columnOf(ref) : cells.length;
      const kind = /\bt="(\w+)"/.exec(attrs!)?.[1];
      const value = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
      while (cells.length < at) cells.push('');
      cells[at] = kind === 's' ? shared[Number(value)] ?? '' : kind === 'inlineStr' ? decode(textOf(body)) : kind === 'str' ? decode(value) : digits(value);
    }
    return cells;
  });
}

export async function fromXlsx(file: Uint8Array<ArrayBuffer>): Promise<string[][]> {
  const parts = await unzip(file, (name) => /^xl\/(worksheets\/sheet\d+|sharedStrings)\.xml$/.test(name));
  const first = [...parts.keys()].filter((n) => n.includes('worksheets')).sort((a, b) => Number(/\d+/.exec(a)) - Number(/\d+/.exec(b)))[0];
  if (!first) throw new Error('no sheet');
  return readSheet(parts.get(first)!, parts.get('xl/sharedStrings.xml') ?? '');
}

export async function readTable(file: File): Promise<string[][]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return /\.xlsx$/i.test(file.name) ? (await fromXlsx(bytes)).map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean)) : parseCsv(readText(bytes));
}
