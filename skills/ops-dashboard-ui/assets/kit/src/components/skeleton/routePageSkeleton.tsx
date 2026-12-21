import { PageSkeleton, type PageSkeletonProps } from './PageSkeleton';

export type RouteSkeletonMap = Array<[prefix: string, props: PageSkeletonProps]>;

export function routePageSkeleton(pathname: string, map: RouteSkeletonMap = []) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const hit = map.find(([prefix]) => (prefix === '/' ? path === '/' : path === prefix || path.startsWith(`${prefix}/`)));
  return <PageSkeleton {...(hit?.[1] ?? { columns: 7 })} />;
}
