import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useTranslation } from 'react-i18next';
import Info from 'lucide-react/dist/esm/icons/info.mjs';
import { StatusBadge, type StatusTone } from './StatusBadge';
import { PageTabs } from '@/components/shared';
import { Sheet } from '@/components/sheet';
import { usePhone } from '@/hooks/usePhone';
import { cn } from '@/lib/utils';

export interface StateInfo {
  label: string;
  tone: StatusTone;
  meaning: string;
  next?: string;
}

export interface StateSet {
  id: string;
  title: string;
  rows: StateInfo[];
}

function StateTable({ rows: all, current }: { rows: StateInfo[]; current?: string }) {
  const { t } = useTranslation();
  const rows = [...all.filter((r) => r.label === current), ...all.filter((r) => r.label !== current)];
  const now = <span className="text-xs font-medium text-primary-text">{t('states.now')}</span>;
  return (
    <>
      <ul className="m-0 flex list-none flex-col p-0 sm:hidden">
        {rows.map((row) => (
          <li key={row.label} className={cn('flex flex-col gap-1 border-b border-row-line px-1 py-3 text-[15px] leading-relaxed last:border-0', row.label === current && 'mb-1 rounded-xl border-0 bg-primary-text/10 px-3')}>
            <span className="flex items-center justify-between gap-2"><StatusBadge tone={row.tone}>{row.label}</StatusBadge>{row.label === current ? now : null}</span>
            <span className="text-strong">{row.meaning}</span>
            {!row.next ? null : <span className="text-sm text-muted-foreground">{row.next}</span>}
          </li>
        ))}
      </ul>
      <table className="w-full text-start text-[13px] max-sm:hidden">
        <thead><tr className="text-xs text-muted-foreground"><th className="pb-1 text-start font-medium">{t('states.state')}</th><th className="px-2 pb-1 text-start font-medium">{t('states.meaning')}</th><th className="pb-1 text-start font-medium">{t('states.next')}</th></tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className={cn('border-t border-row-line align-top', row.label === current && 'bg-primary-text/10')}>
              <td className="whitespace-nowrap py-1.5"><StatusBadge tone={row.tone}>{row.label}</StatusBadge>{row.label === current ? <span className="block pt-0.5">{now}</span> : null}</td>
              <td className="px-2 py-1.5 text-foreground">{row.meaning}</td>
              <td className="py-1.5 text-muted-foreground">{row.next ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export interface StatusHelpProps {
  of: StateSet[];
  current?: Record<string, string>;
}

const BUTTON = 'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-primary-text transition-colors hover:bg-accent data-[popup-open]:bg-accent max-sm:size-10';

export function StatusHelp({ of, current }: StatusHelpProps) {
  const { t } = useTranslation();
  const small = usePhone();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(of[0]!.id);
  const label = t('states.explain', { list: of.map((x) => x.title).join(' · ') });
  const icon = <Info className="size-[18px]" aria-hidden />;
  if (small) {
    return (
      <span data-prevent-row-click className="contents" onClick={(event) => event.stopPropagation()}>
        <button type="button" aria-haspopup="dialog" aria-label={label} onClick={() => setOpen(true)} className={BUTTON}>{icon}</button>
        <Sheet
          open={open}
          onClose={() => setOpen(false)}
          title={of.length > 1 ? t('states.title') : of[0]!.title}
          tabs={of.length > 1 ? <PageTabs scroll label={t('states.title')} active={tab} onSelect={setTab} tabs={of.map((x) => ({ id: x.id, label: x.title }))} /> : null}
        >
          <StateTable key={tab} rows={of.find((x) => x.id === tab)!.rows} current={current?.[tab]} />
        </Sheet>
      </span>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger type="button" data-prevent-row-click aria-label={label} title={t('states.title')} className={BUTTON}>{icon}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-[300]" sideOffset={6} align="end" collisionPadding={8}>
          <Popover.Popup className="popup flex max-h-[min(76dvh,560px)] w-[min(560px,calc(100vw-1rem))] flex-col gap-3 overflow-y-auto rounded-xl border border-input bg-popover p-3 text-start shadow-xl outline-none">
            {of.map((set) => (
              <section key={set.id}>
                <Popover.Title className="m-0 mb-1.5 text-[15px] font-semibold text-strong">{set.title}</Popover.Title>
                <StateTable rows={set.rows} current={current?.[set.id]} />
              </section>
            ))}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
