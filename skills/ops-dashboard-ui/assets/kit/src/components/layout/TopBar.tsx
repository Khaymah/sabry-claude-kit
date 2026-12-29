import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.mjs';
import { Avatar } from '@/components/ops/Avatar';
import type { ShellUser } from './Sidebar';

export const TOP_ICON = 'flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-strong';

export interface TopBarProps {
  user: ShellUser;
  onUser: () => void;
  onRefresh?: () => void;
  children?: ReactNode;
}

export function TopBar({ user, onUser, onRefresh, children }: TopBarProps) {
  const { t } = useTranslation();
  const [turns, setTurns] = useState(0);
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
      {onRefresh ? (
        <button type="button" aria-label={t('common.refresh')} title={t('common.refresh')} onClick={() => { setTurns(turns + 1); onRefresh(); }} className={TOP_ICON}>
          <RefreshCw className="size-[18px] transition-transform duration-500 motion-reduce:transition-none" style={{ transform: `rotate(${turns * 360}deg)` }} aria-hidden />
        </button>
      ) : null}
      {children}
      <button type="button" onClick={onUser} className="ms-1 flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-start hover:bg-accent">
        <Avatar name={user.name} photo={user.avatarUrl} />
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-[13px] font-semibold text-strong">{user.name}</span>
          {user.role ? <span className="truncate text-xs text-muted-foreground">{user.role}</span> : null}
        </span>
      </button>
    </div>
  );
}
