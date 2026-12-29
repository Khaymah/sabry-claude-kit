import TriangleAlert from 'lucide-react/dist/esm/icons/triangle-alert.mjs';
import { useTranslation } from 'react-i18next';
import { useRules } from './store';
import { fillValues, type RuleBlock } from './versions';

function LiveText({ children }: { children: string }) {
  const { t } = useTranslation();
  const { values } = useRules();
  return fillValues(children, values).map((part, i) => (part.live ? <b key={i} title={t('rules.liveValue')} className="font-semibold text-primary-text">{part.text}</b> : part.text));
}

export function RuleView({ blocks }: { blocks: RuleBlock[] }) {
  return (
    <div className="flex max-w-[76ch] flex-col gap-3 text-[15px] leading-relaxed text-foreground">
      {blocks.map((b) => {
        if (b.kind === 'list') return <ul key={b.id} className="m-0 flex list-none flex-col gap-1.5 p-0">{b.items!.filter((x) => x.trim()).map((x, i) => <li key={i} className="flex gap-2.5"><span aria-hidden className="mt-[11px] size-1.5 shrink-0 rounded-full bg-primary-text" /><span><LiveText>{x}</LiveText></span></li>)}</ul>;
        if (b.kind === 'table') return (
          <div key={b.id} className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[260px] text-start text-sm">
              <thead><tr className="bg-muted text-[13px] text-muted-foreground">{b.head!.map((h, i) => <th key={i} className="px-3 py-2 text-start font-medium">{h}</th>)}</tr></thead>
              <tbody>{b.rows!.map((r, i) => <tr key={i} className="border-t border-row-line">{r.map((c, k) => <td key={k} className={k ? 'px-3 py-2' : 'px-3 py-2 font-medium text-strong'}><LiveText>{c}</LiveText></td>)}</tr>)}</tbody>
            </table>
          </div>
        );
        if (b.kind === 'note') return <p key={b.id} className="m-0 flex gap-2.5 rounded-xl bg-warning-soft px-3 py-2.5 text-sm text-warning-text"><TriangleAlert className="mt-1 size-4 shrink-0" aria-hidden /><span><LiveText>{b.text ?? ''}</LiveText></span></p>;
        return <p key={b.id} className="m-0 whitespace-pre-line"><LiveText>{b.text ?? ''}</LiveText></p>;
      })}
    </div>
  );
}
