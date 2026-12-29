import i18n from '@/i18n';
import { toast } from 'sonner';
import type { ImportTarget } from '@/app/datasets';
import { can } from '@/app/access';
import { me } from '@/app/directory';
import { MODULES } from '@/app/modules';
import type { Cell } from '@/lib/csv';
import { downloadTable } from '@/lib/download';
import { DAY, say } from '@/lib/sample';
import { createStore, newId } from '@/lib/store';
import { filterReady, passes, type Every, type Spec } from './spec';

export type IoTab = 'export' | 'templates' | 'schedules' | 'import' | 'jobs';
export interface Template { id: string; name: string; note: string; kind: 'quick' | 'advanced'; spec: Spec; shared: boolean; by: string; uses: number; last: number | null }
export interface MapTemplate { id: string; name: string; target: string; names: Record<string, string>; by: string }
export interface Schedule { id: string; title: string; spec: Spec; every: Every; time: string; to: string[]; on: boolean; by: string }
export type Outcome = Record<'added' | 'again' | 'skipped' | 'bad', number>;
export interface Job { id: string; type: 'export' | 'import'; title: string; file: string; rows: number; size: number; status: 'working' | 'done' | 'failed'; progress: number; at: number; by: string; spec?: Spec; result?: Outcome; report?: Array<[number, string, string]> }

const NOW = Date.now();
const sample: Spec = { set: 'people', format: 'xlsx', columns: [{ id: 'code' }, { id: 'name' }, { id: 'title' }, { id: 'dept' }, { id: 'joined' }], filters: [] };
interface IoState { templates: Template[]; maps: MapTemplate[]; schedules: Schedule[]; jobs: Job[]; loaded: { spec: Spec; kind: Template['kind']; at: number } | null; draft: Pick<Template, 'spec' | 'kind'> | null }
const store = createStore<IoState>({
  templates: [{ id: 'T1', name: say('Whole team', 'كل الفريق'), note: say('For the monthly meeting', 'للاجتماع الشهري'), kind: 'advanced', spec: sample, shared: true, by: 'u1', uses: 6, last: NOW - 3 * DAY }],
  maps: [],
  schedules: [{ id: 'S1', title: say('Whole team', 'كل الفريق'), spec: sample, every: 'month', time: '08:00', to: ['mona.adel@example.com'], on: true, by: 'u1' }],
  jobs: [{ id: 'J1', type: 'export', title: say('Whole team', 'كل الفريق'), file: 'team.xlsx', rows: 16, size: 9_800, status: 'done', progress: 100, at: NOW - DAY, by: 'u1', spec: sample }],
  loaded: null,
  draft: null,
}, { name: 'data-io', local: ['loaded', 'draft'] });

export const useIo = store.use;
export const SETS = MODULES.flatMap((m) => m.datasets ?? []);
export const TARGETS: ImportTarget[] = MODULES.flatMap((m) => m.targets ?? []);
export const setOf = (spec: Spec) => SETS.find((x) => x.id === spec.set);
export const seesOwn = (by: string, shared = false) => me().role === 'owner' || by === me().id || shared;

export const loadSpec = (spec: Spec, kind: Template['kind']) => store.set({ loaded: { spec, kind, at: Date.now() } });
export const clearLoaded = () => store.set({ loaded: null });
export const setDraft = (draft: IoState['draft']) => store.set({ draft });

export const addTemplate = (input: Pick<Template, 'name' | 'note' | 'kind' | 'spec' | 'shared'>) => store.set((s) => ({ templates: [{ ...input, id: newId('T'), by: me().id, uses: 0, last: null }, ...s.templates] }));
export const editTemplate = (id: string, change: Partial<Template>) => store.set((s) => ({ templates: s.templates.map((x) => (x.id === id ? { ...x, ...change } : x)) }));
export function dropTemplate(id: string): () => void {
  const gone = store.get().templates.filter((x) => x.id === id);
  store.set((s) => ({ templates: s.templates.filter((x) => x.id !== id) }));
  return () => store.set((s) => ({ templates: [...gone, ...s.templates] }));
}
export const addMap = (input: Omit<MapTemplate, 'id' | 'by'>) => store.set((s) => ({ maps: [{ ...input, id: newId('M'), by: me().id }, ...s.maps.filter((m) => !(m.name === input.name && m.target === input.target && m.by === me().id))] }));
export const dropMap = (id: string) => store.set((s) => ({ maps: s.maps.filter((m) => m.id !== id) }));
export const addSchedule = (input: Omit<Schedule, 'id' | 'by' | 'on'>) => store.set((s) => ({ schedules: [{ ...input, id: newId('S'), by: me().id, on: true }, ...s.schedules] }));
export const switchSchedule = (id: string, on: boolean) => store.set((s) => ({ schedules: s.schedules.map((x) => (x.id === id ? { ...x, on } : x)) }));
export const dropSchedule = (id: string) => store.set((s) => ({ schedules: s.schedules.filter((x) => x.id !== id) }));
export function addJob(input: Omit<Job, 'id' | 'at' | 'by'>): string {
  const id = newId('J');
  store.set((s) => ({ jobs: [{ ...input, id, at: Date.now(), by: me().id }, ...s.jobs].slice(0, 200) }));
  return id;
}
export const editJob = (id: string, change: Partial<Job>) => store.set((s) => ({ jobs: s.jobs.map((x) => (x.id === id ? { ...x, ...change } : x)) }));

export const blankSpec = (set: (typeof SETS)[number]): Spec => ({ set: set.id, format: 'xlsx', filters: [], columns: set.columns.filter((c) => !c.off).map(({ id }) => ({ id })) });

export function runSpec(spec: Spec): { title: string; head: string[]; rows: Cell[][] } {
  const set = setOf(spec);
  if (!set) return { title: '', head: [], rows: [] };
  const open = new Map(set.columns.map((c) => [c.id, c]));
  const columns = spec.columns.filter((c) => open.has(c.id));
  const filters = spec.filters.map((f) => ({ f, c: open.get(f.col) })).filter((x) => x.c && filterReady(x.f, x.c.kind ?? 'text'));
  const now = Date.now();
  const rows = set.rows().filter((row) => filters.every(({ f, c }) => passes(c!.of(row), f, c!.kind ?? 'text', now)));
  return { title: i18n.t(set.titleKey), head: columns.map((c) => c.label ?? i18n.t(open.get(c.id)!.labelKey)), rows: rows.map((row) => columns.map((c) => open.get(c.id)!.of(row))) };
}

export function runAndDownload(spec: Spec, name?: string): boolean {
  const { title, head, rows } = runSpec(spec);
  if (!head.length || !can('data.export')) {
    toast.error(i18n.t('dataIo.noColumns'));
    return false;
  }
  const { file, size } = downloadTable(name ?? title, head, rows, spec.format);
  addJob({ type: 'export', title: name ?? title, file, rows: rows.length, size, status: 'done', progress: 100, spec });
  toast.success(i18n.t('dataIo.downloaded', { count: rows.length }));
  return true;
}

export const sizeText = (bytes: number) => (bytes < 1_024 ? `${bytes} B` : bytes < 1_048_576 ? `${(bytes / 1_024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);
