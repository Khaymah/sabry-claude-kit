import Inbox from 'lucide-react/dist/esm/icons/inbox.mjs';
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.mjs';
import Settings from 'lucide-react/dist/esm/icons/settings.mjs';
import type { NavSectionDef, RouteMeta, ShellBrand } from '@/components/layout';
import type { RouteSkeletonMap } from '@/components/skeleton';

export const BRAND: ShellBrand = { monogram: 'OD', titleKey: 'app.brandTitle', subtitleKey: 'app.brandSubtitle' };

export const NAV_SECTIONS: NavSectionDef[] = [
  {
    id: 'work',
    labelKey: 'app.sectionWork',
    items: [
      { id: 'overview', labelKey: 'overview.title', path: '/', icon: LayoutDashboard },
      { id: 'records', labelKey: 'records.title', path: '/records', icon: Inbox },
    ],
  },
  { id: 'system', labelKey: 'app.sectionSystem', items: [{ id: 'settings', labelKey: 'app.settings', path: '/settings', icon: Settings }] },
];

const META: Record<string, RouteMeta> = {
  '/': { titleKey: 'overview.title', sectionKey: 'app.sectionWork', descriptionKey: 'overview.description' },
  '/records': { titleKey: 'records.title', sectionKey: 'app.sectionWork', descriptionKey: 'records.description' },
  '/settings': { titleKey: 'app.settings', sectionKey: 'app.sectionSystem' },
};

export function resolveRouteMeta(pathname: string): RouteMeta {
  return META[pathname] ?? META['/']!;
}

export const ROUTE_SKELETONS: RouteSkeletonMap = [
  ['/', { body: 'home', toolbar: false }],
  ['/records', { columns: 7 }],
];
