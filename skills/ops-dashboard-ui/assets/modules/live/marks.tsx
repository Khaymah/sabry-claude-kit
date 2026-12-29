import { useTranslation } from 'react-i18next';
import Pencil from 'lucide-react/dist/esm/icons/pencil-line.mjs';
import { nameOf, useMe } from '@/app/directory';
import { cn } from '@/lib/utils';
import { usePeers, type Peer } from './live';

function PeerName({ peer }: { peer: Peer }) {
  const { t } = useTranslation();
  return peer.user === useMe().id ? t('live.youElsewhere') : nameOf(peer.user);
}

export function LockBanner({ by }: { by: Peer }) {
  const { t } = useTranslation();
  return (
    <p role="status" data-lock className="m-0 flex items-start gap-2 rounded-xl bg-warning-soft px-3 py-2.5 text-sm text-warning-text">
      <Pencil className="mt-0.5 size-4 shrink-0 animate-pulse motion-reduce:animate-none" aria-hidden />
      <span><b className="font-semibold"><PeerName peer={by} /></b> {t('live.isEditing')} {t('live.opensAfter')}</span>
    </p>
  );
}

export function RecordPeers({ record, className }: { record: string; className?: string }) {
  const { t } = useTranslation();
  const peers = usePeers();
  const seen = new Map<string, Peer>();
  for (const p of peers) if ((p.view === record || p.edit === record) && (!seen.has(p.user) || p.edit === record)) seen.set(p.user, p);
  if (!seen.size) return null;
  return (
    <span role="status" data-peers className={cn('flex min-w-0 flex-wrap items-center gap-1.5 text-xs', className)} data-wrap>
      {[...seen.values()].map((p) => (
        <span key={p.tab} className={cn('inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 font-medium', p.edit === record ? 'bg-warning-soft text-warning-text' : 'bg-muted text-muted-foreground')}>
          {p.edit === record ? <Pencil className="size-3 shrink-0" aria-hidden /> : <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />}
          <span><PeerName peer={p} /> {t(p.edit === record ? 'live.edits' : 'live.views')}</span>
        </span>
      ))}
    </span>
  );
}
