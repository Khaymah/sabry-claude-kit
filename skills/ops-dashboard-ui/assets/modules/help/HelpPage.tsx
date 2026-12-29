import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { SearchFilter } from '@/components/filters';
import { StatusChips } from '@/components/ops';
import { cn } from '@/lib/utils';
import { GoTo } from './GoTo';
import { FAQS } from './content';

export default function HelpPage() {
  const { t } = useTranslation();
  const [topic, setTopic] = useState('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const q = query.trim().toLowerCase();
  const topics = [...new Set(FAQS.map((f) => f.topic))];
  const list = FAQS.filter((f) => (topic === 'all' || f.topic === topic) && [f.q, ...f.a].join(' ').toLowerCase().includes(q));
  const toggle = (id: string) => { const next = new Set(open); if (!next.delete(id)) next.add(id); setOpen(next); };
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="min-w-0 max-w-full flex-[999_1_360px]"><StatusChips label={t('help.topic')} value={topic} onChange={setTopic} chips={[{ value: 'all', label: t('help.all'), count: FAQS.length }, ...topics.map((x) => ({ value: x, label: x, count: FAQS.filter((f) => f.topic === x).length }))]} /></div>
        <SearchFilter label={t('smart.search')} placeholder={t('help.ask')} value={query} onChange={setQuery} className="flex-1 md:max-w-[260px]" />
      </div>
      {list.length ? (
        <div className="flex flex-col gap-1.5">
          {list.map((f) => {
            const shown = open.has(f.id) || Boolean(q);
            return (
              <section key={f.id} className="rounded-[16px] border border-border bg-card">
                <button type="button" aria-expanded={shown} aria-controls={`a-${f.id}`} onClick={() => toggle(f.id)} className="flex min-h-12 w-full items-center gap-3 rounded-[16px] px-3.5 py-2 text-start text-[15px] font-medium text-strong hover:bg-accent/60">
                  <span className="flex-1">{f.q}</span>
                  <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', shown && 'rotate-180')} aria-hidden />
                </button>
                <div id={`a-${f.id}`} className="faq-answer" data-open={shown || undefined} inert={!shown}>
                  <div className="min-h-0 overflow-hidden"><div className="flex max-w-[76ch] flex-col gap-2 px-3.5 pb-3.5 text-[15px] leading-relaxed text-foreground">{f.a.map((p) => <p key={p} className="m-0">{p}</p>)}<GoTo page={f.page} /></div></div>
                </div>
              </section>
            );
          })}
        </div>
      ) : <p className="m-0 rounded-[20px] border border-dashed border-input px-4 py-10 text-center text-sm text-muted-foreground">{t('help.none')}</p>}
    </div>
  );
}
