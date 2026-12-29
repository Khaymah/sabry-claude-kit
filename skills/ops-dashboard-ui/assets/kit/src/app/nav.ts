import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.mjs';
import type { NavSectionDef, RouteMeta, ShellBrand } from '@/components/layout';
import type { RouteSkeletonMap } from '@/components/skeleton';

export const BRAND: ShellBrand = { monogram: 'OD', titleKey: 'app.brandTitle', subtitleKey: 'app.brandSubtitle' };

export const NAV_SECTIONS: NavSectionDef[] = [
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

const META: Record<string, RouteMeta> = {
  '/': { titleKey: 'overview.title', sectionKey: 'app.sectionWork' },
  '/records': { titleKey: 'records.title', sectionKey: 'app.sectionWork' },
};

export function resolveRouteMeta(pathname: string): RouteMeta {
  return META[pathname] ?? META['/']!;
}

export const ROUTE_SKELETONS: RouteSkeletonMap = [
  ['/', { body: 'home', toolbar: false }],
  ['/records', { columns: 7 }],
];
