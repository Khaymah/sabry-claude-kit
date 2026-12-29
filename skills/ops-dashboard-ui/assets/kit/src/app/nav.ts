import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.mjs';
import type { NavSectionDef, RouteMeta, ShellBrand } from '@/components/layout';
import { MODULES } from './modules';
import type { RouteSkeletonMap } from '@/components/skeleton';

export const BRAND: ShellBrand = { monogram: 'OD', titleKey: 'app.brandTitle', subtitleKey: 'app.brandSubtitle' };

const OWN_SECTIONS: NavSectionDef[] = [
  {
    id: 'work',
    labelKey: 'app.sectionWork',
    items: [
      { id: 'overview', labelKey: 'overview.title', path: '/', icon: LayoutDashboard },
    ],
  },
  {
    id: 'data',
    labelKey: 'app.sectionData',
    items: [
      { id: 'records', labelKey: 'records.title', path: '/records', icon: Inbox },
    ],
  },
];

const PAGES = MODULES.flatMap((m) => m.pages ?? []);

export const NAV_SECTIONS: NavSectionDef[] = PAGES.reduce<NavSectionDef[]>((sections, page) => {
  const known = sections.some((s) => s.id === page.section);
  return known
    ? sections.map((s) => (s.id === page.section ? { ...s, items: [...s.items, page] } : s))
    : [...sections, { id: page.section, labelKey: page.sectionLabelKey, items: [page] }];
}, OWN_SECTIONS);

const ITEMS = NAV_SECTIONS.flatMap((s) => s.items.map((item) => ({ item, meta: { titleKey: item.labelKey, sectionKey: s.labelKey } as RouteMeta })));
const at = (pathname: string) => ITEMS.find(({ item }) => item.path !== '/' && (pathname === item.path || pathname.startsWith(`${item.path}/`))) ?? ITEMS[0]!;

export const resolveRouteMeta = (pathname: string): RouteMeta => at(pathname).meta;
export const pageIdOf = (pathname: string) => at(pathname).item.id;

export const ROUTE_SKELETONS: RouteSkeletonMap = [
  ['/', { body: 'home', toolbar: false }],
  ['/records', { columns: 7 }],
  ...PAGES.map((p): RouteSkeletonMap[number] => [p.path, p.skeleton ?? { columns: 6 }]),
];
