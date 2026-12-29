import { useTranslation } from 'react-i18next';
import { useAccess } from '@/app/access';
import { useDirectory, type Person } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { RowActionsMenu } from '@/components/shared';
import { moveWithUndo } from './move';
import { canPlace } from './orgTree';

export function PersonMenu({ person }: { person: Person }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { can } = useAccess();
  const edit = can('people.edit');
  return (
    <RowActionsMenu
      actions={[
        { id: 'open', label: t('org.open'), onSelect: () => openSheet('person', person.id, person.name) },
        { id: 'edit', label: t('common.edit'), hidden: !edit, onSelect: () => openSheet('personForm', person.id, t('people.edit')) },
        ...(edit ? people.filter((p) => canPlace(people, person, p)).map((p, i) => ({ id: `to-${p.id}`, label: t('org.moveTo', { name: p.name }), separatorBefore: i === 0, onSelect: () => moveWithUndo(person, p) })) : []),
      ]}
    />
  );
}
