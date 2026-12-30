import ArrowLeftRight from 'lucide-react/dist/esm/icons/arrow-left-right.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';
import { peopleSet } from './peopleSet';

const dataIo: AppModule = {
  id: 'data-io',
  pages: [{ id: 'data', labelKey: 'dataIo.title', path: '/data', icon: ArrowLeftRight, section: 'data', sectionLabelKey: 'app.sectionData', Component: retryLazy(() => import('./DataPage')), skeleton: { tabs: 5, body: 'blocks' } }],
  sheets: {
    exportTemplate: { View: sheetView(() => import('./TemplateSheet')), edits: 'template' },
    exportSchedule: { View: sheetView(() => import('./ScheduleSheet')) },
  },
  datasets: [peopleSet],
};

export default dataIo;
