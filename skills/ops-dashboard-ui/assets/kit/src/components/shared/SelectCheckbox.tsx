import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';

export interface SelectCheckboxProps {
  label: string;
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: () => void;
  className?: string;
}

export function SelectCheckbox({ label, checked, indeterminate = false, disabled, onChange, className }: SelectCheckboxProps) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <span data-prevent-row-click className={cn('flex size-6 items-center justify-center', className)} onClick={(event) => event.stopPropagation()}>
      <input
        ref={ref}
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="size-4 cursor-pointer rounded border-input disabled:cursor-not-allowed disabled:opacity-40"
      />
    </span>
  );
}
