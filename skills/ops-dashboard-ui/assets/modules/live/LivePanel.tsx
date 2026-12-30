import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import Pencil from 'lucide-react/dist/esm/icons/pencil-line.mjs';
import { useConnection } from '@/app/connection';
import { nameOf, personOf } from '@/app/directory';
import { resolveRouteMeta } from '@/app/nav';
import { useSheets } from '@/app/sheets';
import { TopPanel } from '@/components/layout';
import { Avatar } from '@/components/ops';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { DEMO } from '@/lib/sample';
import { cn } from '@/lib/utils';
import { usePeers, type Peer } from './live';
import { aimMate, setMateOn, useMate } from './mate';

export default function LivePanel() {
  const { t } = useTranslation();
  const peers = usePeers();
  const offline = useConnection().down !== null;
  const mate = useMate();
  const open = useSheets().filter((s) => s.open && ['request', 'person'].includes(s.kind)).at(-1);
  useEffect(() => { if (open) aimMate({ record: `${open.kind}:${open.id}`, title: open.title }); }, [open]);
  const people = [...new Map(peers.map((p) => [p.user, p])).values()];
  const doing = (p: Peer) => {
    if (p.edit) return <span className="flex items-center gap-1 text-warning-text"><Pencil className="size-3 shrink-0" aria-hidden /><span>{t('live.editing', { title: p.title || t('live.record') })}</span></span>;
    return p.view ? t('live.viewing', { title: p.title }) : t('live.onPage', { page: t(resolveRouteMeta(p.page).titleKey) });
  };
  return (
    <TopPanel
      label={offline ? t('live.offline') : t('live.with', { n: people.length })}
      className="px-2 text-[13px] text-foreground"
      trigger={
        <>
          <span aria-hidden className="relative flex size-2">{offline ? null : <span className="absolute inset-0 animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" />}<span className={cn('size-2 rounded-full', offline ? 'bg-muted-foreground' : 'bg-success')} /></span>
          {!offline && people.length ? <span className="flex -space-x-2 rtl:space-x-reverse">{people.slice(0, 3).map((p) => <span key={p.tab} className="rounded-full ring-2 ring-sidebar"><Avatar name={nameOf(p.user)} size="size-6 text-[11px]" /></span>)}</span> : <span className="max-md:sr-only">{t(offline ? 'live.offline' : 'live.live')}</span>}
        </>
      }
    >
      {() => (
        <>
          <h2 className="m-0 text-sm font-semibold text-strong">{t('live.title')}</h2>
          <p className="m-0 text-[13px] text-muted-foreground">{t(offline ? 'live.stale' : 'live.hint')}</p>
          {peers.length ? <ul className="m-0 flex list-none flex-col gap-1 p-0">{peers.map((p) => <li key={p.tab} data-peer className="flex items-center gap-2 rounded-lg bg-muted px-2 py-1.5 text-sm"><Avatar name={nameOf(p.user)} size="size-7" /><span className="flex min-w-0 flex-1 flex-col"><span className="font-medium text-strong">{nameOf(p.user)}<span className="font-normal text-muted-foreground"> · {personOf(p.user)?.title}</span></span><span className="text-xs text-muted-foreground">{doing(p)}</span></span></li>)}</ul> : offline ? null : <p className="m-0 rounded-lg bg-muted px-2 py-2 text-sm text-muted-foreground">{t('live.nobody')}</p>}
          {DEMO ? (
            <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border p-2">
              <span className="text-xs text-muted-foreground">{t('live.demoOnly')}</span>
              <Button size="sm" variant="outline" className="h-9" onClick={() => window.open(window.location.href, '_blank')}>{t('live.secondTab')}</Button>
              <label htmlFor="live-mate" className="flex min-h-9 cursor-pointer items-center justify-between gap-2 text-[13px]"><span>{t('live.mate')}</span><Switch id="live-mate" checked={mate} onCheckedChange={setMateOn} /></label>
            </div>
          ) : null}
        </>
      )}
    </TopPanel>
  );
}
