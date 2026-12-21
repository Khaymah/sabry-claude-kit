import { Link, NavLink, useLocation } from 'react-router-dom';
import { useEffect, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import LogOut from 'lucide-react/dist/esm/icons/log-out.mjs';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { LanguageSwitcher, ThemeToggle } from '@/components/shared';
import { Skeleton } from '@/components/skeleton';

export interface NavItemDef {
  id: string;
  labelKey: string;
  path: string;
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  match?: string[];
}

export interface NavSectionDef {
  id: string;
  labelKey?: string;
  items: NavItemDef[];
}

export interface ShellBrand {
  monogram: string;
  titleKey: string;
  subtitleKey?: string;
}

export interface ShellUser {
  name: string;
  role?: string;
  avatarUrl?: string;
  profilePath?: string;
}

export interface SidebarProps {
  brand: ShellBrand;
  sections: NavSectionDef[];
  user: ShellUser | null;
  onLogout: () => void;
  ready?: boolean;
  badges?: Record<string, number | undefined>;
  badgesLoading?: string[];
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}

function isItemActive(item: NavItemDef, pathname: string): boolean {
  const prefixes = item.match ?? [item.path];
  return prefixes.some((prefix) => (prefix === '/' ? pathname === '/' : pathname === prefix || pathname.startsWith(`${prefix}/`)));
}

function NavItem({ item, badge, badgeLoading, onNavigate }: { item: NavItemDef; badge?: number; badgeLoading?: boolean; onNavigate?: () => void }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const Icon = item.icon;
  const active = isItemActive(item, pathname);
  return (
    <Link
      to={item.path}
      aria-current={active ? 'page' : undefined}
      onClick={onNavigate}
      className={[
        'flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors',
        active ? 'bg-primary-text/[0.13] font-semibold text-primary-text' : 'font-medium text-foreground/80 hover:bg-accent hover:text-strong',
      ].join(' ')}
    >
      <Icon className="size-[18px] shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-start">{t(item.labelKey)}</span>
      {badge ? (
        <span className="ms-auto inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-full bg-destructive/16 px-[3.5px] text-xs font-semibold text-danger-text">
          {badge}
        </span>
      ) : badgeLoading ? (
        <Skeleton className="ms-auto h-[22px] w-[22px] rounded-full" />
      ) : null}
    </Link>
  );
}

function NavSkeleton({ sections }: { sections: NavSectionDef[] }) {
  return (
    <div role="status" aria-busy="true" className="flex flex-col gap-[9px]">
      {sections.map((section) => (
        <div key={section.id} aria-hidden className="flex flex-col gap-1">
          {section.labelKey ? (
            <span className="flex px-1.75 pb-1">
              <Skeleton className="h-3 w-14" />
            </span>
          ) : null}
          {section.items.map((item) => (
            <div key={item.id} className="flex min-h-9 items-center gap-2.5 rounded-lg px-2.5">
              <Skeleton className="size-[18px] shrink-0" />
              <Skeleton className="h-3 w-24" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function Sidebar({ brand, sections, user, onLogout, ready = true, badges = {}, badgesLoading = [], mobileOpen = false, onMobileClose }: SidebarProps) {
  const { t, i18n } = useTranslation();
  const isRtl = i18n.dir() === 'rtl';
  const visible = sections.filter((section) => section.items.length > 0);

  useEffect(() => {
    if (!mobileOpen || !onMobileClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onMobileClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileOpen, onMobileClose]);

  return (
    <>
      <button
        type="button"
        aria-label={t('nav.closeSidebar')}
        onClick={onMobileClose}
        tabIndex={mobileOpen ? 0 : -1}
        className={['fixed inset-0 z-40 bg-scrim transition-opacity md:hidden', mobileOpen ? 'opacity-100' : 'pointer-events-none opacity-0'].join(' ')}
      />
      <aside
        aria-label={t('nav.dashboardSidebar')}
        className={[
          'flex h-dvh min-h-0 w-[232px] shrink-0 flex-col gap-[9px] border-e border-border bg-sidebar px-2 py-2.5',
          'max-md:fixed max-md:inset-y-0 max-md:start-0 max-md:z-50 max-md:transition-transform max-md:duration-200 max-md:ease-out',
          mobileOpen ? 'max-md:translate-x-0' : ['max-md:pointer-events-none', isRtl ? 'max-md:translate-x-full' : 'max-md:-translate-x-full'].join(' '),
          'md:static md:z-auto md:translate-x-0',
        ].join(' ')}
      >
        <div className="flex shrink-0 items-center gap-1.5 px-0.75">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary text-base font-bold tracking-wide text-primary-foreground" aria-hidden>
            {brand.monogram}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-start">
            <span className="truncate text-[15px] font-semibold text-strong">{t(brand.titleKey)}</span>
            {brand.subtitleKey ? <span className="truncate text-xs text-muted-foreground">{t(brand.subtitleKey)}</span> : null}
          </div>
          <button
            type="button"
            onClick={onMobileClose}
            aria-label={t('nav.closeSidebar')}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent hover:text-strong md:hidden"
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>

        <nav aria-label={t('nav.mainNavigation')} className="scroll-mobile flex min-h-0 flex-1 flex-col gap-[9px] overflow-y-auto">
          {!ready ? <NavSkeleton sections={sections} /> : null}
          {ready
            ? visible.map((section) => (
                <div key={section.id} role="group" aria-label={section.labelKey ? t(section.labelKey) : undefined} className="flex flex-col gap-1">
                  {section.labelKey ? <span className="px-1.75 pb-1 text-xs font-semibold text-muted-foreground/90">{t(section.labelKey)}</span> : null}
                  {section.items.map((item) => (
                    <NavItem key={item.id} item={item} badge={badges[item.id]} badgeLoading={badgesLoading.includes(item.id)} onNavigate={onMobileClose} />
                  ))}
                </div>
              ))
            : null}
        </nav>

        <div className="flex shrink-0 flex-col gap-1.5">
          <div className="flex items-center gap-1">
            <ThemeToggle className="h-10 flex-1" />
            <LanguageSwitcher className="h-10 flex-1" />
          </div>
          {user ? (
            <div className="flex items-center gap-1.5 rounded-[14px] border border-border bg-card p-1.5">
              <NavLink to={user.profilePath ?? '/profile'} title={t('nav.profile')} onClick={onMobileClose} className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xl">
                {user.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" className="size-[38px] shrink-0 rounded-full object-cover" />
                ) : (
                  <div className="flex size-[38px] shrink-0 items-center justify-center rounded-full bg-accent text-sm font-semibold text-primary-text">
                    {user.name.charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 flex-1 text-start">
                  <p className="truncate text-[13px] font-semibold text-strong">{user.name}</p>
                  {user.role ? <p className="truncate text-xs text-muted-foreground">{user.role}</p> : null}
                </div>
              </NavLink>
              <button
                type="button"
                onClick={onLogout}
                title={t('nav.logout')}
                aria-label={t('nav.logout')}
                className="flex size-11 shrink-0 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-accent hover:text-strong md:size-10"
              >
                <LogOut className="size-[18px] rtl:rotate-180" aria-hidden />
              </button>
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
}
