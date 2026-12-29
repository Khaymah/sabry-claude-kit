import { useDirectory } from '@/app/directory';
import { openSheet } from '@/app/sheets';

export function PersonLink({ id, empty }: { id: string | null; empty: string }) {
  const person = useDirectory().people.find((p) => p.id === id);
  if (!person) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <button type="button" data-prevent-row-click onClick={(e) => { e.stopPropagation(); openSheet('person', person.id, person.name); }} className="rounded text-start text-foreground underline-offset-4 hover:text-primary-text hover:underline min-h-6">
      {person.name}
    </button>
  );
}
