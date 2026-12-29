import i18n from '@/i18n';
import { toast } from 'sonner';
import { patchPerson, type Person } from '@/app/directory';

export const ZOOM = { min: 0.4, max: 1.4 };

export function moveWithUndo(person: Person, to: Person) {
  const before = { boss: person.boss, dept: person.dept };
  patchPerson(person.id, { boss: to.id, dept: to.dept });
  toast.success(i18n.t('org.moved', { name: person.name, boss: to.name }), { action: { label: i18n.t('common.undo'), onClick: () => patchPerson(person.id, before) } });
}
