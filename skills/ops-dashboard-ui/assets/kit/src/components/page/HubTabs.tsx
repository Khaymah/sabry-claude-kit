import type { ReactNode } from 'react';
import { PageTabs } from '@/components/shared/PageTabs';
import { useUrlTab } from './useUrlTab';

export interface HubTab<T extends string> {
  id: T;
  label: string;
  navId?: string;
  count?: number | string;
  tone?: 'default' | 'danger';
  countLoading?: boolean;
  render: () => ReactNode;
}

export interface HubTabsProps<T extends string> {
  tabs: Array<HubTab<T>>;
  label: string;
  before?: (active: T) => ReactNode;
  canView?: (navId: string) => boolean;
}

export function HubTabs<T extends string>({ tabs, label, before, canView }: HubTabsProps<T>) {
  const visible = tabs.filter((tab) => !tab.navId || !canView || canView(tab.navId));
  const ids = visible.map((tab) => tab.id);
  const [active, select] = useUrlTab<T>(ids, ids[0] ?? tabs[0]!.id);
  const current = visible.find((tab) => tab.id === active);

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {visible.length > 1 ? (
        <PageTabs
          label={label}
          tabs={visible.map(({ id, label: tabLabel, count, tone, countLoading }) => ({ id, label: tabLabel, count, tone, countLoading }))}
          active={active}
          onSelect={select}
        />
      ) : null}
      {current && before ? before(current.id) : null}
      <div role="tabpanel" aria-labelledby={`tab-${active}`} className="min-w-0">
        {current?.render()}
      </div>
    </div>
  );
}
