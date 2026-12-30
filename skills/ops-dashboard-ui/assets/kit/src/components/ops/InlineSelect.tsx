export function InlineSelect({ label, value, options, onChange, describedBy }: { describedBy?: string; label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void }) {
  return (
    <span data-prevent-row-click onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} className="inline-flex">
      <select aria-label={label} aria-describedby={describedBy} value={value} onChange={(e) => onChange(e.target.value)} className="h-8 rounded-lg border border-input bg-muted px-2 text-[13px] text-strong">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </span>
  );
}
