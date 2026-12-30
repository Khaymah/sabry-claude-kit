import { Link, NavLink, useLocation } from 'react-router-dom';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { useTranslation } from 'react-i18next';
import LogOut from 'lucide-react/dist/esm/icons/log-out.mjs';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { usePhone } from '@/hooks/usePhone';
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
  logo?: string;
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
  foldable?: boolean;
  footer?: ReactNode;
  railFooter?: (expand: () => void) => ReactNode;
  onExpand?: () => void;
  folded?: boolean;
}

function isItemActive(item: NavItemDef, pathname: string): boolean {
  const prefixes = item.match ?? [item.path];
  return prefixes.some((prefix) => (prefix === '/' ? pathname === '/' : pathname === prefix || pathname.startsWith(`${prefix}/`)));
}

const FADE = 'transition-opacity duration-200 ease-out';

function NavItem({ item, badge, badgeLoading, rail, onNavigate }: { item: NavItemDef; rail: boolean; badge?: number; badgeLoading?: boolean; onNavigate?: () => void }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const Icon = item.icon;
  const active = isItemActive(item, pathname);
  return (
    <Link
      to={item.path}
      aria-current={active ? 'page' : undefined}
      onClick={onNavigate}
      data-tip={rail ? `${t(item.labelKey)}${badge ? ` (${badge})` : ''}` : undefined}
      data-tip-side={rail ? '' : undefined}
      className={[
        'relative z-[1] flex min-h-9 items-center gap-2.5 overflow-hidden rounded-lg px-2.5 text-sm transition-colors duration-200',
        active ? 'nav-active font-semibold text-primary-text' : 'font-medium text-foreground/80 hover:bg-accent hover:text-strong',
      ].join(' ')}
    >
      <span className="relative shrink-0">
        <Icon className="size-[18px]" aria-hidden />
        {badge ? <span aria-hidden className={`absolute -end-1 -top-1 size-2 rounded-full bg-danger-text ring-2 ring-sidebar ${FADE} ${rail ? 'opacity-100' : 'opacity-0'}`} /> : null}
      </span>
      <span className={`min-w-0 flex-1 overflow-hidden whitespace-nowrap text-start ${FADE} ${rail ? 'opacity-0' : 'text-ellipsis opacity-100'}`}>{t(item.labelKey)}</span>
      {badge ? (
        <span className={`ms-auto inline-flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-full bg-destructive/16 px-[3.5px] text-xs font-semibold text-danger-text ${FADE} ${rail ? 'opacity-0' : 'opacity-100'}`}>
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

function NavSection({ section, badges, badgesLoading, foldable, rail, onNavigate }: { rail: boolean; section: NavSectionDef; badges: Record<string, number | undefined>; badgesLoading: string[]; foldable: boolean; onNavigate?: () => void }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const holdsActive = section.items.some((item) => isItemActive(item, pathname));
  const folds = foldable && section.labelKey !== undefined;
  const shown = !folds || open || holdsActive || rail;
  return (
    <div role="group" aria-label={section.labelKey ? t(section.labelKey) : undefined} className="flex flex-col gap-1">
      {folds ? (
        <button type="button" aria-expanded={shown} disabled={rail} onClick={() => setOpen(!open)} className={`flex min-h-9 items-center justify-between overflow-hidden whitespace-nowrap rounded-lg px-1.75 text-start text-xs font-semibold text-muted-foreground hover:bg-accent ${FADE} ${rail ? 'opacity-0' : 'opacity-100'}`}>
          {t(section.labelKey!)}
          <ChevronDown className={shown ? 'size-4 rotate-180 transition-transform' : 'size-4 transition-transform'} aria-hidden />
        </button>
      ) : section.labelKey ? (
        <span className="relative block px-1.75 pb-1 text-xs font-semibold text-muted-foreground/90">
          <span className={`block overflow-hidden whitespace-nowrap ${FADE} ${rail ? 'opacity-0' : 'opacity-100'}`}>{t(section.labelKey)}</span>
          <span aria-hidden className={`absolute inset-x-2 top-1/2 h-px bg-input ${FADE} ${rail ? 'opacity-100' : 'opacity-0'}`} />
        </span>
      ) : null}
      {shown ? section.items.map((item) => <NavItem key={item.id} item={item} badge={badges[item.id]} badgeLoading={badgesLoading.includes(item.id)} rail={rail} onNavigate={onNavigate} />) : null}
    </div>
  );
}

export function Sidebar({ brand, sections, user, onLogout, ready = true, badges = {}, badgesLoading = [], mobileOpen = false, onMobileClose, foldable = false, footer, railFooter, onExpand, folded = false }: SidebarProps) {
  const { t, i18n } = useTranslation();
  const isRtl = i18n.dir() === 'rtl';
  const phone = usePhone();
  const rail = folded && !phone;
  const visible = sections.filter((section) => section.items.length > 0);
  const { pathname } = useLocation();
  const navRef = useRef<HTMLElement | null>(null);
  const [pill, setPill] = useState<{ top: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current=page]');
      const next = active ? { top: active.offsetTop, height: active.offsetHeight } : null;
      setPill((current) => (current?.top === next?.top && current?.height === next?.height ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    for (const child of nav.children) observer.observe(child);
    return () => observer.disconnect();
  }, [pathname, sections, foldable, rail]);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const mark = () => {
      nav.toggleAttribute('data-above', nav.scrollTop > 4);
      nav.toggleAttribute('data-below', nav.scrollHeight - nav.clientHeight - nav.scrollTop > 4);
    };
    mark();
    nav.addEventListener('scroll', mark, { passive: true });
    const observer = new ResizeObserver(mark);
    observer.observe(nav);
    for (const child of nav.children) observer.observe(child);
    return () => {
      nav.removeEventListener('scroll', mark);
      observer.disconnect();
    };
  }, [sections, foldable, rail]);

  useLayoutEffect(() => {
    navRef.current?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest' });
  }, [pathname]);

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
      <div className={`shrink-0 md:relative md:z-20 ${rail ? 'md:w-[64px]' : 'md:w-[240px]'}`}>
      <aside
        aria-label={t('nav.dashboardSidebar')}
        data-rail={rail || undefined}
        inert={phone && !mobileOpen}
        className={[
          'flex h-dvh min-h-0 w-[240px] shrink-0 flex-col gap-[9px] overflow-hidden border-e border-border bg-sidebar px-3 py-2.5',
          'md:[contain:layout_paint]',
          'max-md:fixed max-md:inset-y-0 max-md:start-0 max-md:z-50 max-md:transition-transform max-md:duration-200 max-md:ease-out',
          mobileOpen ? 'max-md:translate-x-0' : ['max-md:pointer-events-none', isRtl ? 'max-md:translate-x-full' : 'max-md:-translate-x-full'].join(' '),
          'md:absolute md:inset-y-0 md:start-0 md:translate-x-0',
          rail ? 'md:w-[64px]' : '',
        ].join(' ')}
      >
        <div className="flex shrink-0 items-center gap-1.5">
          {brand.logo ? <img src={brand.logo} alt="" className="size-10 shrink-0 rounded-xl object-contain" /> : (
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary text-base font-bold tracking-wide text-primary-foreground" aria-hidden>
              {brand.monogram}
            </div>
          )}
          <div className={`flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden whitespace-nowrap text-start ${FADE} ${rail ? 'opacity-0' : 'opacity-100'}`}>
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

        <nav aria-label={t('nav.mainNavigation')} className="side-scroll relative flex min-h-0 flex-1 flex-col gap-[9px] overflow-y-auto overflow-x-hidden overscroll-contain" ref={navRef}>
          {pill ? <span aria-hidden className="nav-pill" style={{ transform: `translateY(${pill.top}px)`, height: pill.height }} /> : null}
          {!ready ? <NavSkeleton sections={sections} /> : null}
          {ready
            ? visible.map((section) => (
                <NavSection key={section.id} section={section} badges={badges} badgesLoading={badgesLoading} foldable={foldable} rail={rail} onNavigate={onMobileClose} />
              ))
            : null}
        </nav>

        {footer ? (
          <div className="grid shrink-0 items-end">
            <div inert={rail} className={`w-[216px] min-w-0 [grid-area:1/1] ${FADE} max-md:w-full ${rail ? 'pointer-events-none opacity-0' : 'opacity-100'}`}>{footer}</div>
            {railFooter && onExpand ? <div inert={!rail} className={`flex w-[40px] justify-center [grid-area:1/1] ${FADE} max-md:hidden ${rail ? 'opacity-100' : 'pointer-events-none opacity-0'}`}>{railFooter(onExpand)}</div> : null}
          </div>
        ) : (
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
        )}
      </aside>
      </div>
    </>
  );
}
