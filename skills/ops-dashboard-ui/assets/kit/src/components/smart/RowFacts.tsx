import type { ReactNode } from 'react';
import { usePhone } from '@/hooks/usePhone';

export function RowFacts({ items }: { items: Array<{ label: string; value: ReactNode }> }) {
  const phone = usePhone();
  return (
    <dl className={phone ? 'card-facts' : 'm-0 flex flex-wrap gap-x-4 gap-y-1.5'} data-count={items.length}>
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="truncate text-[11px] leading-4 text-muted-foreground">{item.label}</dt>
          <dd className="m-0 min-w-0 text-[13px] leading-5 whitespace-normal text-foreground">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
