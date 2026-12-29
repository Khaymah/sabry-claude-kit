import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import Bell from 'lucide-react/dist/esm/icons/bell.mjs';
import { openSheet } from '@/app/sheets';
import { TopPanel } from '@/components/layout';
import { Button } from '@/components/ui/button';
import { formatDate, formatTime } from '@/lib/formatDate';
import { useNow } from '@/lib/useNow';
import { dayStart } from './days';
import { dueNow, setDone, useMyEvents, type CalendarEvent } from './store';

export default function ReminderBell() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const events = useMyEvents();
  const due = dueNow(events, now);
  const next = events.filter((e) => !e.done && !due.includes(e) && dayStart(e.at) >= dayStart(now)).slice(0, 5);
  return (
    <TopPanel label={due.length ? t('calendar.waiting', { n: due.length }) : t('calendar.reminders')} trigger={<><Bell className="size-[18px]" aria-hidden />{due.length ? <span aria-hidden className="absolute end-0.5 top-0.5 max-md:end-1.5 max-md:top-1.5 flex min-w-4 items-center justify-center rounded-full bg-danger-text px-1 text-[10px] font-semibold text-card"><bdi>{due.length}</bdi></span> : null}</>}>
      {(close) => {
        const row = (e: CalendarEvent) => (
          <li key={e.id} className="flex items-center gap-1 rounded-lg bg-muted px-2 py-1">
            <button type="button" onClick={() => { close(); openSheet('event', e.id, t('calendar.edit')); }} className="flex min-h-9 min-w-0 flex-1 flex-col justify-center rounded text-start hover:underline">
              <span className="text-sm font-medium text-strong">{e.text}</span>
              <span className="text-xs text-muted-foreground">{formatDate(e.at)}{e.allDay ? null : <> · <bdi>{formatTime(e.at)}</bdi></>}</span>
            </button>
            {e.kind === 'reminder' ? <Button size="sm" variant="outline" onClick={() => setDone(e.id, true)}>{t('calendar.done')}</Button> : null}
          </li>
        );
        const list = (title: string, items: CalendarEvent[]) => (items.length ? <><h2 className="m-0 text-xs font-semibold text-muted-foreground">{title}</h2><ul className="m-0 flex list-none flex-col gap-1 p-0">{items.map(row)}</ul></> : null);
        return (
          <>
            {list(t('calendar.today'), due)}
            {list(t('calendar.upcoming'), next)}
            {due.length + next.length ? null : <p className="m-0 py-2 text-center text-sm text-muted-foreground">{t('calendar.nothing')}</p>}
            <div className="flex justify-between gap-1.5">
              <Button size="sm" onClick={() => { close(); openSheet('event', 'reminder', t('calendar.newReminder')); }}>{t('calendar.newReminder')}</Button>
              <Button size="sm" variant="outline" onClick={() => { close(); navigate('/calendar'); }}>{t('calendar.openPage')}</Button>
            </div>
          </>
        );
      }}
    </TopPanel>
  );
}
