import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { nameOf, useDirectory } from '@/app/directory';
import { closeSheet, openSheet, type OpenSheet } from '@/app/sheets';
import { Avatar, StatusBadge, Timeline } from '@/components/ops';
import { Button } from '@/components/ui/button';
import { formatDate } from '@/lib/formatDate';
import { audienceOf, useRules } from './store';

export default function ReadersSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const [id, mode] = sheet.id.split(':');
  const rule = useRules().rules.find((r) => r.id === id);
  if (!rule) return null;
  if (mode === 'history') return <LayerSheet sheet={sheet} size="sm" description={rule.title}><Timeline items={rule.history.map((h) => ({ key: String(h.version), label: `${t('rules.version', { n: h.version })}: ${h.note}`, at: `${formatDate(h.at)} · ${nameOf(h.by)}` }))} /></LayerSheet>;
  const who = audienceOf(rule, people);
  const left = who.filter((p) => rule.acks[p.id] !== rule.version);
  return (
    <LayerSheet sheet={sheet} size="sm" description={rule.title} footer={<Button disabled={!left.length} onClick={() => { toast.success(t('rules.reminded', { count: left.length })); closeSheet(sheet.key); }}>{t('rules.remind', { n: left.length })}</Button>}>
      <div className="flex flex-col">
        {[...left, ...who.filter((p) => !left.includes(p))].map((p) => (
          <button key={p.id} type="button" onClick={() => openSheet('person', p.id, p.name)} className="flex min-h-12 items-center gap-2 rounded-lg px-1.5 text-start text-sm hover:bg-accent">
            <Avatar name={p.name} />
            <span className="min-w-0 flex-1"><span className="block truncate font-medium text-strong">{p.name}</span><span className="text-xs text-muted-foreground">{p.title}</span></span>
            {left.includes(p) ? <StatusBadge tone="warning">{t(rule.acks[p.id] ? 'rules.oldVersion' : 'rules.notYet')}</StatusBadge> : <StatusBadge tone="success">{t('rules.agreed')}</StatusBadge>}
          </button>
        ))}
      </div>
    </LayerSheet>
  );
}
