import { cn } from '@/lib/utils';
import { FILTER_CONTROL } from './styles';

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectFilterProps {
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (next: string) => void;
  label: string;
  className?: string;
}

export function SelectFilter({ value, options, onChange, label, className }: SelectFilterProps) {
  return (
    <select aria-label={label} title={label} value={value} onChange={(event) => onChange(event.target.value)} className={cn(FILTER_CONTROL, 'max-w-[170px]', className)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
