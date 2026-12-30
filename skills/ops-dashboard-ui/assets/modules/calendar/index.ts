import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';

const calendar: AppModule = {
  id: 'calendar',
  pages: [{ id: 'calendar', labelKey: 'calendar.title', path: '/calendar', icon: CalendarDays, section: 'work', sectionLabelKey: 'app.sectionWork', Component: retryLazy(() => import('./CalendarPage')), skeleton: { body: 'blocks' } }],
  sheets: { event: { View: sheetView(() => import('./EventSheet')) } },
  TopBar: retryLazy(() => import('./ReminderBell')),
};

export default calendar;
