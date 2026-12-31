import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LayerSheet } from '@/app/LayerSheet';
import { nameOf } from '@/app/directory';
import { openSheet, type OpenSheet } from '@/app/sheets';
import { DiffView, PageTabs, SelectCheckbox } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { ago } from '@/lib/formatDate';
import { lineDiff } from '@/lib/lineDiff';
import { useNow } from '@/lib/useNow';
import { visibleProse } from '@/lib/visible';
import { MarkdownReader } from './MarkdownReader';
import { latest, useDocuments, type MarkdownDocument } from './store';

type Tab = 'read' | 'versions';

export default function DocumentSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const document = useDocuments().find((each) => each.id === sheet.id);
  const [tab, setTab] = useState<Tab>('read');
  if (!document) return <LayerSheet sheet={sheet} size="lg"><p className="m-0 text-sm text-muted-foreground">{t('documents.gone')}</p></LayerSheet>;
  return (
    <LayerSheet
      sheet={sheet}
      size="lg"
      expandable
      title={document.name}
      tabs={<PageTabs<Tab> label={document.name} active={tab} onSelect={setTab} tabs={[{ id: 'read', label: t('documents.read') }, { id: 'versions', label: t('documents.versions') }]} />}
      footer={<Button type="button" aria-haspopup="dialog" onClick={() => openSheet('documentForm', document.id, t('documents.edit'))}>{t('common.edit')}</Button>}
    >
      <div key={tab} className="tab-enter">{tab === 'read' ? <MarkdownReader content={latest(document).text} reveal={visibleProse} /> : <Versions document={document} />}</div>
    </LayerSheet>
  );
}

function Versions({ document }: { document: MarkdownDocument }) {
  const { t } = useTranslation();
  const now = useNow(60_000);
  const [picked, setPicked] = useState<number[]>(() => document.versions.slice(0, 2).map((each) => each.version));
  const [older, newer] = document.versions.filter((each) => picked.includes(each.version)).sort((a, b) => a.version - b.version);
  const lines = useMemo(() => (older && newer ? lineDiff(older.text, newer.text) : []), [older, newer]);
  const toggle = (version: number) => setPicked((now_) => (now_.includes(version) ? now_.filter((each) => each !== version) : [...now_, version].slice(-2)));
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <p className="m-0 text-[13px] text-muted-foreground">{t('documents.pick')}</p>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {document.versions.map((each) => (
          <li key={each.version} className="flex items-center gap-2 rounded-xl border border-border px-2.5 py-1.5 text-sm">
            <SelectCheckbox checked={picked.includes(each.version)} onChange={() => toggle(each.version)} label={t('documents.pickOne', { version: each.version })} />
            <bdi dir="ltr" className="font-semibold text-strong">{`v${each.version}`}</bdi>
            <span className="min-w-0 text-muted-foreground">{nameOf(each.by)} · {ago(each.at, now)}</span>
          </li>
        ))}
      </ul>
      {older && newer ? <DiffView lines={lines} label={t('documents.difference', { older: older.version, newer: newer.version })} /> : older ? <MarkdownReader content={older.text} reveal={visibleProse} /> : null}
    </div>
  );
}
