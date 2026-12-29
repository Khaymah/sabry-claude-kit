import type { ReactNode } from 'react';

export type BadgeVariant =
  | 'brand'
  | 'alternative'
  | 'gray'
  | 'danger'
  | 'success'
  | 'warning';

export interface BadgeProps {
  children: ReactNode;
  variant: BadgeVariant;
  title?: string;
  className?: string;
}

function variantClassName(variant: BadgeVariant): string {
  switch (variant) {
    case 'brand':
      return 'bg-brand-softer text-fg-brand-strong';
    case 'alternative':
      return 'bg-neutral-primary-soft text-heading';
    case 'gray':
      return 'bg-neutral-secondary-medium text-heading';
    case 'danger':
      return 'bg-danger-soft text-fg-danger-strong';
    case 'success':
      return 'bg-success-soft text-fg-success-strong';
    case 'warning':
      return 'bg-warning-soft text-fg-warning';
  }
}

export function Badge({ children, variant, title, className }: BadgeProps) {
  return (
    <span
      data-badge
      title={title}
      className={[
        'inline-flex items-center whitespace-nowrap rounded-md px-1.5 py-1 text-xs font-medium',
        variantClassName(variant),
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </span>
  );
}

