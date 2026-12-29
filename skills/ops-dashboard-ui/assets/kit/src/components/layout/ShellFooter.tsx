import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import LogOut from 'lucide-react/dist/esm/icons/log-out.mjs';
import Settings from 'lucide-react/dist/esm/icons/settings.mjs';
import { Avatar } from '@/components/ops/Avatar';
import { Button } from '@/components/ui/button';
import type { ShellUser } from './Sidebar';

export interface ShellFooterProps {
  user: ShellUser;
  onSettings: () => void;
  onLogout: () => void;
}

export function ShellFooter({ user, onSettings, onLogout, children }: ShellFooterProps & { children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 flex-col gap-1.5 rounded-[14px] border border-border bg-card p-2">
      <div className="flex min-w-0 items-center gap-2">
        <Avatar name={user.name} photo={user.avatarUrl} />
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-[13px] font-semibold text-strong">{user.name}</span>
          {user.role ? <span className="truncate text-xs text-muted-foreground">{user.role}</span> : null}
        </span>
      </div>
      {children}
      <div className="flex items-center gap-1.5">
        <Button variant="outline" size="sm" className="h-9 min-w-0 flex-1 px-2.5" aria-haspopup="dialog" onClick={onSettings}><Settings aria-hidden />{t('settings.title')}</Button>
        <Button variant="outline" size="sm" className="size-9 shrink-0 p-0" aria-label={t('nav.logout')} title={t('nav.logout')} onClick={onLogout}><LogOut className="rtl:rotate-180" aria-hidden /></Button>
      </div>
    </div>
  );
}

const RAIL = 'flex size-[38px] items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-strong focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30';

export function RailFooter({ user, onSettings, onLogout, expand }: ShellFooterProps & { expand: () => void }) {
  const { t } = useTranslation();
  const items = [
    { label: [user.name, user.role].filter(Boolean).join(' · '), run: expand, icon: <Avatar name={user.name} photo={user.avatarUrl} size="size-7" /> },
    { label: t('settings.title'), run: onSettings, icon: <Settings className="size-[18px]" aria-hidden /> },
    { label: t('nav.logout'), run: onLogout, icon: <LogOut className="size-[18px] rtl:rotate-180" aria-hidden /> },
  ];
  return <div className="flex flex-col gap-0.5">{items.map((x) => <button key={x.label} type="button" aria-label={x.label} data-tip={x.label} data-tip-side="" onClick={x.run} className={RAIL}>{x.icon}</button>)}</div>;
}
