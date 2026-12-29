import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.mjs';
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.mjs';
import Sparkles from 'lucide-react/dist/esm/icons/sparkles.mjs';
import { LayerSheet } from '@/app/LayerSheet';
import { nameOf, useDirectory } from '@/app/directory';
import { openSheet, swapSheet, type OpenSheet } from '@/app/sheets';
import { Block, Countdown, DetailRow, DetailRows, PersonLink, PhoneLinks, StatusBadge, StatusHelp, StepDots, Timeline } from '@/components/ops';
import { TEXTAREA_CLASS } from '@/components/page';
import { PageTabs } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { ago, formatDate, formatNumber, formatTime } from '@/lib/formatDate';
import { usePreferences } from '@/preferences';
import { CHIP, PRIORITY_TONE, STAGE_TONE, TIER_TONE } from './look';
import { addNote, patchRequest, quoteTotal, useRequests } from './store';
import { tierOf, type ServiceRequest } from './types';
import { useStates } from './useStates';

type Tab = 'now' | 'data' | 'quotes' | 'log';
const TABS: Tab[] = ['now', 'data', 'quotes', 'log'];
const STEP = 'flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent disabled:opacity-30';

function Header({ row }: { row: ServiceRequest }) {
  const { t } = useTranslation();
  const states = useStates();
  const tier = tierOf(row.score);
  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5" data-wrap>
        <StatusBadge tone={STAGE_TONE[row.stage]}>{t(`requests.stage.${row.stage}`)}</StatusBadge>
        <StatusBadge tone={TIER_TONE[tier]}><bdi>{row.score}%</bdi>&nbsp;{t(`requests.tier.${tier}`)}</StatusBadge>
        {row.priority === 'high' ? <StatusBadge tone={PRIORITY_TONE.high}>{t('requests.priority.high')}</StatusBadge> : null}
        <span className={CHIP}>{t(`requests.channel.${row.channel}`)}</span>
        <StatusHelp of={states} current={{ stage: t(`requests.stage.${row.stage}`), tier: t(`requests.tier.${tier}`) }} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-sm" data-wrap>
        <PhoneLinks phone={row.phone} />
        {row.due ? <Countdown to={row.due} /> : null}
        <span className="text-muted-foreground">{t('requests.owner')}: <PersonLink id={row.owner} empty={t('people.unassigned')} /></span>
      </div>
    </div>
  );
}

function Notes({ row }: { row: ServiceRequest }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  return (
    <Block title={t('requests.notes')}>
      <textarea id={`rn-${row.id}`} aria-label={t('requests.notes')} rows={2} className={TEXTAREA_CLASS} placeholder={t('requests.notePlaceholder')} value={text} onChange={(e) => setText(e.target.value)} />
      <Button size="sm" variant="outline" className="self-start" disabled={!text.trim()} onClick={() => { addNote(row.id, text.trim()); setText(''); toast.success(t('requests.noteSaved')); }}>{t('requests.saveNote')}</Button>
      {row.notes.map((n) => <div key={n.at} className="flex flex-col border-t border-border pt-1.5 text-sm"><span className="text-xs text-muted-foreground">{ago(n.at)}</span><span className="whitespace-pre-wrap">{n.text}</span></div>)}
    </Block>
  );
}

function Now({ row }: { row: ServiceRequest }) {
  const { t } = useTranslation();
  const call = (reached: boolean) => {
    patchRequest(row.id, reached ? { stage: row.stage === 'new' ? 'contacted' : row.stage, missed: 0 } : { missed: row.missed + 1, stage: row.stage === 'new' ? 'contacted' : row.stage }, reached ? 'called' : 'noAnswer');
    toast.success(t('requests.saved'));
  };
  const path = ['new', 'contacted', 'visit', 'quoted', 'approved', 'closed'] as const;
  const at = path.findIndex((x) => x === row.stage);
  return (
    <>
      {at >= 0 ? <Block title={t('requests.progress')}><StepDots labels={path.map((x) => t(`requests.stage.${x}`))} at={row.stage === 'closed' ? path.length : at} /></Block> : null}
      {row.stage === 'visit' ? (
        <Block title={t('requests.visit')} aside={row.due ? <Countdown to={row.due} /> : null}>
          {row.due ? <p className="m-0 text-sm">{formatDate(row.due)} · <bdi>{formatTime(row.due)}</bdi></p> : null}
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" aria-haspopup="dialog" onClick={() => openSheet('requestVisit', `${row.id}:done`, t('requests.visitDone'))}>{t('requests.visitDone')}</Button>
            <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestVisit', `${row.id}:missed`, t('requests.visitMissed'))}>{t('requests.visitMissed')}</Button>
          </div>
        </Block>
      ) : null}
      {['new', 'contacted'].includes(row.stage) ? (
        <Block title={t('requests.call')}>
          {row.missed ? <p className="m-0 text-sm font-medium text-danger-text">{t('requests.missedTimes', { count: row.missed })}</p> : <p className="m-0 text-sm text-muted-foreground">{t('requests.callHint')}</p>}
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" onClick={() => call(true)}>{t('requests.reached')}</Button>
            <Button size="sm" variant="outline" onClick={() => call(false)}>{t('requests.noAnswer')}</Button>
            <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestVisit', `${row.id}:set`, t('requests.setVisit'))}>{t('requests.setVisit')}</Button>
          </div>
        </Block>
      ) : null}
      {['closed', 'cancelled'].includes(row.stage) ? null : (
        <section className="ai-card flex flex-col gap-2 rounded-xl p-3">
          <h3 className="m-0 flex items-center gap-1.5 text-[15px] font-semibold"><Sparkles className="size-4" aria-hidden />{t('requests.insight')}</h3>
          <p className="m-0 text-sm leading-relaxed">{t(row.score >= 50 ? 'requests.insightHot' : 'requests.insightCold')}</p>
        </section>
      )}
      <Notes key={row.id} row={row} />
      <Block title={t('requests.latest')}><Timeline items={row.events.slice(0, 3).map((e, i) => ({ key: `${e.at}-${i}`, label: t(`requests.event.${e.key}`), at: `${nameOf(e.who)} · ${ago(e.at)}`, note: e.note }))} /></Block>
    </>
  );
}

export default function RequestSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const prefs = usePreferences();
  const rows = useRequests();
  useDirectory();
  const [tab, setTab] = useState<Tab>('now');
  const at = rows.findIndex((r) => r.id === sheet.id);
  const row = rows[at];
  if (!row) return null;
  const go = (step: number) => { const next = rows[at + step]; if (next) swapSheet(sheet.key, next.id, next.name); };
  const tabs = prefs.profile !== 'long';
  const money = (value: number | null) => (value === null ? '—' : <bdi className="tabular-nums">{formatNumber(value)}</bdi>);
  const open = !['closed', 'cancelled'].includes(row.stage);
  const parts: Record<Tab, ReactNode> = {
    now: <Now key={row.id} row={row} />,
    data: (
      <Block title={t('requests.tabs.data')} aside={<Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestForm', row.id, t('requests.edit'))}>{t('common.edit')}</Button>}>
        <DetailRows>
          <DetailRow label={t('requests.cityTitle')}>{t(`requests.city.${row.city}`)}</DetailRow>
          <DetailRow label={t('requests.serviceTitle')}>{row.services.map((x) => t(`requests.service.${x}`)).join(t('requests.comma'))}</DetailRow>
          <DetailRow label={t('requests.priorityTitle')}>{t(`requests.priority.${row.priority}`)}</DetailRow>
          <DetailRow label={t('requests.budget')}>{money(row.budget)}</DetailRow>
          <DetailRow label={t('requests.deposit')}>{money(row.deposit)}</DetailRow>
          <DetailRow label={t('requests.created')}><bdi>{formatDate(row.created)}</bdi></DetailRow>
        </DetailRows>
      </Block>
    ),
    quotes: (
      <Block title={t('requests.tabs.quotes')} aside={open ? <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestQuote', row.id, t('requests.newQuote'))}>{t('requests.newQuote')}</Button> : null}>
        {row.quotes.length ? row.quotes.map((q) => (
          <div key={q.id} className="flex flex-col gap-1 rounded-xl bg-muted px-2.5 py-2 text-sm">
            <span className="flex items-center justify-between gap-2"><bdi className="font-medium text-strong">{q.id}</bdi><bdi className="font-semibold tabular-nums text-strong">{formatNumber(quoteTotal(q))}</bdi></span>
            <span className="text-xs text-muted-foreground">{nameOf(q.by)} · {formatDate(q.at)}{q.discount ? ` · ${t('requests.discount')} ${q.discount}%` : ''}</span>
            {q.items.map((x, i) => <span key={i} className="flex justify-between gap-2 text-[13px]"><span>{x.label} × <bdi>{x.count}</bdi></span><bdi className="tabular-nums">{formatNumber(x.count * x.price)}</bdi></span>)}
          </div>
        )) : <p className="m-0 text-sm text-muted-foreground">{t('requests.noQuotes')}</p>}
      </Block>
    ),
    log: (
      <Block title={t('requests.tabs.log')} aside={<Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestComment', row.id, t('requests.comment'))}>{t('requests.comment')}</Button>}>
        <Timeline items={row.events.map((e, i) => ({ key: `${e.at}-${i}`, label: t(`requests.event.${e.key}`), at: `${nameOf(e.who)} · ${formatDate(e.at)} ${formatTime(e.at)}`, note: e.note }))} />
      </Block>
    ),
  };
  return (
    <LayerSheet
      sheet={sheet}
      size={prefs.width as 'md' | 'lg' | 'xl'}
      expandable
      title={row.name}
      headerExtra={
        <span className="flex">
          <button type="button" aria-label={t('requests.previous')} title={t('requests.previous')} disabled={at === 0} onClick={() => go(-1)} className={STEP}><ChevronRight className="size-[18px] ltr:rotate-180" aria-hidden /></button>
          <button type="button" aria-label={t('requests.next')} title={t('requests.next')} disabled={at === rows.length - 1} onClick={() => go(1)} className={STEP}><ChevronLeft className="size-[18px] ltr:rotate-180" aria-hidden /></button>
        </span>
      }
      headerContent={<Header row={row} />}
      tabs={tabs ? <PageTabs<Tab> label={t('requests.sections')} active={tab} onSelect={setTab} tabs={TABS.map((id) => ({ id, label: t(`requests.tabs.${id}`), count: id === 'log' ? row.events.length : id === 'quotes' && row.quotes.length ? row.quotes.length : undefined }))} /> : null}
      footer={open ? (
        <>
          <Button variant="outline" aria-haspopup="dialog" onClick={() => openSheet('requestAssign', row.id, t('requests.assign'))}>{t('requests.assign')}</Button>
          {row.stage === 'quoted' ? <Button onClick={() => { patchRequest(row.id, { stage: 'approved' }, 'approved'); toast.success(t('requests.saved')); }}>{t('requests.approve')}</Button>
            : row.stage === 'approved' ? <Button onClick={() => { patchRequest(row.id, { stage: 'closed', due: null }, 'closed'); toast.success(t('requests.saved')); }}>{t('requests.close')}</Button>
              : <Button aria-haspopup="dialog" onClick={() => openSheet('requestQuote', row.id, t('requests.newQuote'))}>{t('requests.newQuote')}</Button>}
        </>
      ) : null}
    >
      <div key={`${row.id}-${tabs ? tab : 'all'}`} className="tab-enter flex flex-col gap-2.5">{tabs ? parts[tab] : TABS.map((id) => <div key={id} className="flex flex-col gap-2.5">{parts[id]}</div>)}</div>
    </LayerSheet>
  );
}
