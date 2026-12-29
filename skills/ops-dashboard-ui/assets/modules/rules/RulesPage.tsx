import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { useAccess } from '@/app/access';
import { nameOf, useDirectory, useMe } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { SearchFilter } from '@/components/filters';
import { StatusBadge, StatusChips } from '@/components/ops';
import { SectionCard } from '@/components/page';
import { RowActionsMenu } from '@/components/shared';
import { PhoneAction, SortList } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { usePhone } from '@/hooks/usePhone';
import { formatDate } from '@/lib/formatDate';
import { cn } from '@/lib/utils';
import { RuleView } from './RuleView';
import { agree, audienceOf, hideRule, needsAck, orderRules, removeRule, saveRule, seesRule, useRules } from './store';
import { wordsOf, type Rule } from './versions';

export default function RulesPage() {
  const { t } = useTranslation();
  const self = useMe();
  const { people } = useDirectory();
  const { can } = useAccess();
  const phone = usePhone();
  const edit = can('rules.edit');
  const all = useRules().rules.filter((r) => seesRule(r, self, edit));
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState('');
  const inFilter = (r: Rule, f: string) => (f === 'all' ? true : f === 'mine' ? needsAck(r, self) : f === 'draft' ? r.state === 'draft' : f === 'every' ? !r.depts.length : r.depts.includes(f));
  const count = (f: string) => all.filter((r) => inFilter(r, f)).length;
  const list = all.filter((r) => inFilter(r, filter) && wordsOf(r).includes(query.trim().toLowerCase()));
  const chosen = list.find((r) => r.id === picked);
  const rule = chosen ?? list[0];
  const reading = phone && Boolean(chosen);
  const chips = [
    { value: 'all', label: t('rules.all'), count: all.length },
    ...(count('mine') || filter === 'mine' ? [{ value: 'mine', label: t('rules.needsYou'), count: count('mine') }] : []),
    { value: 'every', label: t('rules.everyone'), count: count('every') },
    ...[...new Set(all.flatMap((r) => r.depts))].map((d) => ({ value: d, label: d, count: count(d) })),
    ...(edit && (count('draft') || filter === 'draft') ? [{ value: 'draft', label: t('rules.drafts'), count: count('draft') }] : []),
  ];
  const badge = (r: Rule) => (r.state === 'draft' ? <StatusBadge tone="gray">{t('rules.draft')}</StatusBadge> : needsAck(r, self) ? <StatusBadge tone="warning">{t('rules.needsYou')}</StatusBadge> : r.ack && r.acks[self.id] === r.version ? <StatusBadge tone="success">{t('rules.agreed')}</StatusBadge> : null);
  const readers = (r: Rule) => {
    const who = audienceOf(r, people);
    const done = who.filter((p) => r.acks[p.id] === r.version).length;
    return (
      <button type="button" aria-haspopup="dialog" onClick={() => openSheet('ruleReaders', r.id, t('rules.whoAgreed'))} className="flex items-center gap-3 rounded-xl border border-border px-3 py-2.5 text-start text-sm hover:bg-accent">
        <span className="shrink-0 text-muted-foreground">{t('rules.agreed')}</span>
        <span className="h-2 flex-1 rounded-full bg-muted text-success"><span className="bar-fill block h-2 rounded-full" style={{ width: `${(done / Math.max(1, who.length)) * 100}%` }} /></span>
        <bdi className="font-medium tabular-nums text-strong">{done} / {who.length}</bdi>
      </button>
    );
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {reading ? <Button variant="ghost" size="sm" className="h-10 self-start px-2" onClick={() => setPicked('')}><ArrowRight className="ltr:rotate-180" aria-hidden />{t('rules.back')}</Button> : null}
      <div className={cn('flex shrink-0 flex-wrap items-center gap-1.5', reading && 'hidden')}>
        <div className="min-w-0 max-w-full flex-[999_1_360px]"><StatusChips label={t('rules.title')} value={filter} onChange={setFilter} chips={chips} /></div>
        <SearchFilter label={t('smart.search')} placeholder={t('rules.find')} value={query} onChange={setQuery} className="min-w-[200px] md:max-w-[220px]" />
        {edit ? <PhoneAction><Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('rule', 'new', t('rules.new'))}><Plus aria-hidden />{t('rules.new')}</Button></PhoneAction> : null}
      </div>
      {rule ? (
        <div className="grid flex-1 items-start gap-2.5 lg:grid-cols-[300px_minmax(0,1fr)]">
          <nav aria-label={t('rules.index')} className={cn(reading && 'hidden', 'rounded-[20px] border border-border bg-card p-1.5 lg:sticky lg:top-0')}>
            <SortList<Rule> items={list} keyOf={(r) => r.id} labelOf={(r) => r.title} disabled={!edit} onOrder={(next) => orderRules(next.map((r) => r.id))}>
              {(r) => (
                <button type="button" aria-current={r.id === rule.id || undefined} onClick={() => { setPicked(r.id); if (phone) document.querySelector('main')?.scrollTo(0, 0); }} className={cn('flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-start', r.id === rule.id ? 'bg-accent' : 'hover:bg-accent/60')}>
                  <span className={cn('text-sm font-medium', r.id === rule.id ? 'text-primary-text' : 'text-strong')}>{r.title}</span>
                  <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-wrap>{r.depts.join(' · ') || t('rules.everyone')}{badge(r)}</span>
                </button>
              )}
            </SortList>
          </nav>
          <div className={cn('min-w-0', phone && !reading && 'hidden')}>
            <SectionCard key={rule.id} className="tab-enter gap-3 !p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="m-0 text-xl font-semibold text-strong">{rule.title}</h2>
                  <p className="m-0 mt-1 text-[13px] text-muted-foreground">{rule.version ? <>{t('rules.version', { n: rule.version })} · </> : null}{formatDate(rule.at)} · {nameOf(rule.by)}{rule.history.length > 1 ? <> · <button type="button" aria-haspopup="dialog" className="rounded text-primary-text underline-offset-4 hover:underline" onClick={() => openSheet('ruleReaders', `${rule.id}:history`, t('rules.history'))}>{t('rules.history')}</button></> : null}</p>
                </div>
                {edit ? (
                  <span className="flex items-center gap-1.5">
                    <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('rule', rule.id, t('rules.edit'))}>{t('common.edit')}</Button>
                    <RowActionsMenu actions={[
                      { id: 'copy', label: t('rules.copy'), onSelect: () => { setFilter('all'); setPicked(saveRule(null, { title: `${rule.title} (${t('rules.copyMark')})`, depts: rule.depts, blocks: rule.blocks, ack: rule.ack }, false)); toast.success(t('rules.copied')); } },
                      { id: 'hide', label: t('rules.hide'), hidden: rule.state === 'draft', onSelect: () => { hideRule(rule.id); toast(t('rules.hidden')); } },
                      { id: 'delete', label: t('common.delete'), tone: 'danger', separatorBefore: true, onSelect: () => { const undo = removeRule(rule); toast(t('rules.deleted', { title: rule.title }), { action: { label: t('common.undo'), onClick: undo } }); } },
                    ]} />
                  </span>
                ) : null}
              </div>
              <RuleView blocks={rule.blocks} />
              {needsAck(rule, self) ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary-text/50 px-3 py-2.5 text-sm">
                  <span className="text-strong">{t('rules.askYou')}</span>
                  <Button size="sm" onClick={() => { agree(rule.id); toast.success(t('rules.thanks')); }}>{t('rules.agree')}</Button>
                </div>
              ) : null}
              {edit && rule.ack && rule.state === 'live' ? readers(rule) : null}
            </SectionCard>
          </div>
        </div>
      ) : <p className="m-0 rounded-[20px] border border-dashed border-input px-4 py-10 text-center text-sm text-muted-foreground">{t('rules.none')}</p>}
    </div>
  );
}
