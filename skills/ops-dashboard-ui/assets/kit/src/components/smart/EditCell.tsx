import { InlineSelect } from '@/components/ops/InlineSelect';

export interface EditCellProps {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  describedBy?: string;
  onChange: (value: string) => void;
  draggable: boolean;
}

export function EditCell({ label, value, options, describedBy, onChange, draggable }: EditCellProps) {
  return (
    <span data-fill-cell className="inline-flex items-center">
      <InlineSelect label={label} value={value} options={options} onChange={onChange} describedBy={describedBy} />
      {draggable ? (
        <span data-fill-handle data-prevent-row-click aria-hidden className="flex size-6 shrink-0 cursor-ns-resize touch-none items-center justify-center opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100 pointer-coarse:opacity-100 max-md:hidden">
          <span className="size-2 rounded-full bg-primary-text" />
        </span>
      ) : null}
    </span>
  );
}
