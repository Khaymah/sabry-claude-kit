import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.mjs';
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { openSheet } from '@/app/sheets';
import { StatusChips } from '@/components/ops';
import { PhoneAction } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { intlLocale } from '@/lib/intlLocale';
import { useNow } from '@/lib/useNow';
import { MonthView, WeekView } from './CalendarViews';
import { addDays, dayStart } from './days';
import { useMyEvents } from './store';

type View = 'month' | 'week';

export default function CalendarPage() {
  const { t } = useTranslation();
  const phone = usePhone();
  const today = dayStart(useNow(30_000));
  const events = useMyEvents();
  const [view, setView] = useState<View>('month');
  const [selected, setSelected] = useState(today);
  const base = new Date(selected);
  const month = new Date(base.getFullYear(), base.getMonth(), 1);
  const step = (by: number) => {
    if (view === 'week') return setSelected(addDays(selected, by * 7));
    const next = new Date(base.getFullYear(), base.getMonth() + by, 1);
    const now = new Date(today);
    setSelected(next.getMonth() === now.getMonth() && next.getFullYear() === now.getFullYear() ? today : next.getTime());
  };
  const title = new Intl.DateTimeFormat(intlLocale(), view === 'month' ? { month: 'long', year: 'numeric' } : { day: 'numeric', month: 'short' }).format(view === 'month' ? month : selected);
  const actions = (
    <>
      <Button size="sm" variant="outline" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('event', 'reminder', t('calendar.newReminder'))}><Plus aria-hidden />{t('calendar.newReminder')}</Button>
      <Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('event', 'meeting', t('calendar.newMeeting'))}>{t('calendar.newMeeting')}</Button>
    </>
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:justify-between">
        <StatusChips<View> label={t('calendar.view')} value={view} onChange={setView} chips={[{ value: 'month', label: t('calendar.month') }, { value: 'week', label: t('calendar.week') }]} />
        <div role="group" aria-label={t(`calendar.${view}`)} className="flex items-center gap-1">
          <Button size="icon" variant="outline" className="size-8" aria-label={t('calendar.previous')} title={t('calendar.previous')} onClick={() => step(-1)}><ChevronRight className="ltr:rotate-180" aria-hidden /></Button>
          <h2 aria-live="polite" className="m-0 min-w-32 text-center text-[15px] font-semibold text-strong max-md:min-w-[92px] max-md:text-sm">{view === 'month' ? title : t('calendar.fromDay', { day: title })}</h2>
          <Button size="icon" variant="outline" className="size-8" aria-label={t('calendar.next')} title={t('calendar.next')} onClick={() => step(1)}><ChevronLeft className="ltr:rotate-180" aria-hidden /></Button>
          <Button size="sm" variant="outline" className="h-8" onClick={() => setSelected(today)}>{t('calendar.today')}</Button>
        </div>
        <span className="ms-auto max-md:hidden" aria-hidden />
        {phone ? null : actions}
      </div>
      {phone ? <PhoneAction>{actions}</PhoneAction> : null}
      {view === 'month' ? <MonthView today={today} month={month} selected={selected} onSelect={setSelected} events={events} /> : <WeekView today={today} from={selected} events={events} />}
      {phone ? <span aria-hidden className="h-12" /> : null}
    </div>
  );
}
