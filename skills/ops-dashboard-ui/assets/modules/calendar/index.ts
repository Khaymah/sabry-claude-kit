import { lazy } from 'react';
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';

const calendar: AppModule = {
  id: 'calendar',
  pages: [{ id: 'calendar', labelKey: 'calendar.title', path: '/calendar', icon: CalendarDays, section: 'work', sectionLabelKey: 'app.sectionWork', Component: lazy(() => import('./CalendarPage')), skeleton: { body: 'blocks' } }],
  sheets: { event: { View: sheetView(() => import('./EventSheet')) } },
  TopBar: lazy(() => import('./ReminderBell')),
};

export default calendar;
