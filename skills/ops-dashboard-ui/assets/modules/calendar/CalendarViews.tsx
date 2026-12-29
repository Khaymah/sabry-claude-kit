import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import CheckCheck from 'lucide-react/dist/esm/icons/check-check.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { openSheet } from '@/app/sheets';
import { SectionCard } from '@/components/page';
import { Button } from '@/components/ui/button';
import { formatTime } from '@/lib/formatDate';
import { intlLocale } from '@/lib/intlLocale';
import { cn } from '@/lib/utils';
import { addDays, dayStart, inputDate, monthCells } from './days';
import { setDone, type CalendarEvent } from './store';

const longDay = (at: number) => new Intl.DateTimeFormat(intlLocale(), { weekday: 'long', day: 'numeric', month: 'short' }).format(at);
const onDay = (list: CalendarEvent[], day: number) => list.filter((e) => dayStart(e.at) === day);

function useActions() {
  const { t } = useTranslation();
  return {
    add: (day: number) => openSheet('event', `new:${inputDate(day)}`, t('calendar.new')),
    edit: (e: CalendarEvent) => openSheet('event', e.id, t('calendar.edit')),
  };
}

function DayList({ day, events }: { day: number; events: CalendarEvent[] }) {
  const { t } = useTranslation();
  const { edit } = useActions();
  const list = onDay(events, day);
  if (!list.length) return <span className="text-sm text-muted-foreground">{t('calendar.free')}</span>;
  return list.map((e) => (
    <span key={e.id} className={cn('flex items-start gap-1 rounded-lg border-s-2 px-2 py-1.5', e.kind === 'meeting' ? 'border-info bg-muted' : 'border-primary-text bg-primary-text/10')}>
      <button type="button" onClick={() => edit(e)} className="flex min-w-0 flex-1 flex-col gap-0.5 rounded text-start hover:underline">
        <span className={cn('text-sm font-medium text-strong', e.done && 'line-through opacity-60')}>{e.text}</span>
        <span className="text-xs text-muted-foreground">{e.allDay ? null : <><bdi>{formatTime(e.at)}</bdi> · </>}{t(`calendar.${e.kind}`)}{e.place ? ` · ${e.place}` : ''}</span>
      </button>
      {e.done ? null : <Button size="icon" variant="ghost" className="size-8 shrink-0" aria-label={t('calendar.doneOf', { text: e.text })} title={t('calendar.done')} onClick={() => { setDone(e.id, true); toast.success(t('calendar.marked'), { action: { label: t('common.undo'), onClick: () => setDone(e.id, false) } }); }}><CheckCheck aria-hidden /></Button>}
    </span>
  ));
}

export function MonthView({ month, selected, onSelect, today, events }: { month: Date; selected: number; onSelect: (day: number) => void; today: number; events: CalendarEvent[] }) {
  const { t, i18n } = useTranslation();
  const { add, edit } = useActions();
  const m = month.getMonth();
  const cells = monthCells(month.getFullYear(), m, i18n.resolvedLanguage === 'ar' ? 6 : 1);
  const weekday = new Intl.DateTimeFormat(intlLocale(), { weekday: window.innerWidth < 640 ? 'narrow' : 'long' });
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-7 gap-px overflow-hidden rounded-xl border border-border bg-border">
        {cells.slice(0, 7).map((d) => <div key={d} className="truncate bg-muted px-0.5 py-1 text-center text-[11px] font-medium text-muted-foreground sm:text-xs">{weekday.format(d)}</div>)}
        {cells.map((day) => {
          const list = onDay(events, day);
          const date = new Date(day);
          const inside = date.getMonth() === m;
          return (
            <div key={day} className={cn('flex min-h-16 min-w-0 flex-col gap-0.5 p-0.5 sm:min-h-28 sm:p-1', inside ? 'bg-card' : 'bg-muted/50', day === selected && 'ring-2 ring-inset ring-ring')}>
              <div className="flex items-center justify-between gap-0.5">
                <button type="button" aria-label={longDay(day)} aria-pressed={day === selected} aria-current={day === today ? 'date' : undefined} onClick={() => onSelect(day)} className={cn('flex size-7 items-center justify-center rounded-full text-[13px] tabular-nums hover:bg-accent', day === today ? 'bg-primary font-semibold text-primary-foreground hover:bg-primary' : inside ? 'text-strong' : 'text-muted-foreground')}><bdi>{date.getDate()}</bdi></button>
                <button type="button" aria-label={`${t('calendar.new')} ${longDay(day)}`} title={t('calendar.new')} onClick={() => add(day)} className="hidden size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-primary-text sm:flex"><Plus className="size-3.5" aria-hidden /></button>
              </div>
              <button type="button" tabIndex={-1} aria-hidden onClick={() => onSelect(day)} className="flex flex-1 flex-wrap content-start gap-0.5 sm:hidden">
                {list.some((e) => e.kind === 'reminder') ? <span className="size-2 rounded-full bg-primary" /> : null}
                {list.some((e) => e.kind === 'meeting') ? <span className="size-2 rounded-full bg-info" /> : null}
              </button>
              <div className="hidden min-w-0 flex-col gap-0.5 sm:flex">
                {list.slice(0, 3).map((e) => <button key={e.id} type="button" title={e.text} onClick={() => edit(e)} className={cn('min-h-6 truncate rounded px-1 text-start text-xs text-strong', e.kind === 'meeting' ? 'bg-info/15' : 'bg-primary-text/15', e.done && 'line-through opacity-60')}>{e.allDay ? null : <><bdi>{formatTime(e.at)}</bdi> </>}{e.text}</button>)}
                {list.length > 3 ? <button type="button" onClick={() => onSelect(day)} className="min-h-6 rounded text-start text-[11px] text-muted-foreground hover:underline">{t('calendar.more', { n: list.length - 3 })}</button> : null}
              </div>
            </div>
          );
        })}
      </div>
      <SectionCard title={selected === today ? `${t('calendar.today')} · ${longDay(selected)}` : longDay(selected)} aside={<Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => add(selected)}><Plus aria-hidden />{t('calendar.new')}</Button>}>
        <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4"><DayList day={selected} events={events} /></div>
      </SectionCard>
    </div>
  );
}

export function WeekView({ from, today, events }: { from: number; today: number; events: CalendarEvent[] }) {
  const { t } = useTranslation();
  const { add } = useActions();
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4 2xl:grid-cols-7">
      {Array.from({ length: 7 }, (_, i) => addDays(from, i)).map((day) => (
        <SectionCard key={day} className={day === today ? 'border-primary-text/50' : undefined} title={day === today ? t('calendar.today') : day === addDays(today, 1) ? t('calendar.tomorrow') : longDay(day)} aside={<Button size="icon" variant="ghost" className="size-8" aria-label={`${t('calendar.new')} ${longDay(day)}`} title={t('calendar.new')} onClick={() => add(day)}><Plus aria-hidden /></Button>}>
          <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto"><DayList day={day} events={events} /></div>
        </SectionCard>
      ))}
    </div>
  );
}
