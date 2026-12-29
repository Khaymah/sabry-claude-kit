import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Block, DetailRow, DetailRows } from '@/components/ops';
import { Field, FIELD_CLASS, FilePick } from '@/components/page';
import { Button } from '@/components/ui/button';
import { formatNumber } from '@/lib/formatDate';
import { submit } from '@/lib/submit';
import { cn } from '@/lib/utils';
import { addQuote, findRequest, quoteTotal } from './store';

export default function QuoteSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const [items, setItems] = useState([{ label: '', count: '1', price: '' }]);
  const [discount, setDiscount] = useState('0');
  const [file, setFile] = useState('');
  const row = findRequest(sheet.id);
  if (!row) return null;
  const off = Number(discount);
  const clean = items.filter((x) => x.label.trim() && Number(x.count) > 0 && Number(x.price) > 0).map((x) => ({ label: x.label.trim(), count: Number(x.count), price: Number(x.price) }));
  const total = quoteTotal({ items: clean, discount: 0 });
  const due = quoteTotal({ items: clean, discount: off });
  const okDiscount = discount !== '' && off >= 0 && off <= 50;
  const put = (i: number, change: Partial<(typeof items)[number]>) => setItems(items.map((x, k) => (k === i ? { ...x, ...change } : x)));
  const save = () => {
    const id = addQuote(row.id, { items: clean, discount: off, ...(file ? { file } : {}) });
    toast.success(t('requests.quoteSaved', { id }));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="md" description={row.name} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} label={t('requests.saveQuote')} disabled={clean.length !== items.length || !okDiscount} />}>
      <div className="flex flex-col gap-2.5">
        <Block title={t('requests.items')} aside={<Button type="button" size="sm" variant="outline" disabled={items.length >= 12} onClick={() => setItems([...items, { label: '', count: '1', price: '' }])}><Plus aria-hidden />{t('requests.addItem')}</Button>}>
          {items.map((x, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_72px_104px_36px] items-end gap-1.5 max-sm:grid-cols-[72px_minmax(0,1fr)_36px]">
              <Field label={t('requests.item')} className="max-sm:col-span-3"><input id={`qi-${i}`} maxLength={80} className={FIELD_CLASS} value={x.label} onChange={(e) => put(i, { label: e.target.value })} /></Field>
              <Field label={t('requests.count')}><input id={`qc-${i}`} type="number" min={1} dir="ltr" className={FIELD_CLASS} value={x.count} onChange={(e) => put(i, { count: e.target.value })} /></Field>
              <Field label={t('requests.price')}><input id={`qp-${i}`} type="number" min={0} dir="ltr" className={FIELD_CLASS} value={x.price} onChange={(e) => put(i, { price: e.target.value })} /></Field>
              <Button type="button" variant="ghost" className="size-9 p-0 max-md:mb-1" disabled={items.length === 1} aria-label={t('requests.dropItem', { n: i + 1 })} onClick={() => setItems(items.filter((_, k) => k !== i))}><X aria-hidden /></Button>
            </div>
          ))}
        </Block>
        <Block>
          <Field label={`${t('requests.discount')} %`} hint={okDiscount ? undefined : t('requests.wrong.discount')}><input id="q-off" type="number" min={0} max={50} dir="ltr" aria-invalid={okDiscount ? undefined : true} className={FIELD_CLASS} value={discount} onChange={(e) => setDiscount(e.target.value)} /></Field>
          <Field label={t('requests.attach')}><FilePick id="q-file" accept=".pdf,image/*" name={file || undefined} onPick={(f) => setFile(f?.name ?? '')} /></Field>
        </Block>
        <div className={cn('rounded-xl bg-muted px-3 py-1')}>
          <DetailRows>
            <DetailRow label={t('requests.sum')}><bdi className="tabular-nums">{formatNumber(total)}</bdi></DetailRow>
            <DetailRow label={t('requests.discount')}><bdi className="tabular-nums">{formatNumber(total - due)}</bdi></DetailRow>
            <DetailRow label={t('requests.toPay')}><bdi className="text-base font-semibold tabular-nums">{formatNumber(due)}</bdi></DetailRow>
          </DetailRows>
        </div>
      </div>
    </LayerSheet>
  );
}
