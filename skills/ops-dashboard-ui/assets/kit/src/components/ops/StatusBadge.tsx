import type { ReactNode } from 'react';
import { Badge, type BadgeVariant } from '@/components/shared/Badge';

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'gray' | 'brand';

const VARIANT: Record<StatusTone, BadgeVariant> = {
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  info: 'alternative',
  gray: 'gray',
  brand: 'brand',
};

export function StatusBadge({ tone, children, title }: { tone: StatusTone; children: ReactNode; title?: string }) {
  return (
    <Badge variant={VARIANT[tone]} title={title} className="!py-0.5">
      {children}
    </Badge>
  );
}
