import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { patchPerson, personOf } from '@/app/directory';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { ChoiceChips } from '@/components/page';
import { submit } from '@/lib/submit';
import { OWNER } from './roles';
import { useSecurity } from './store';
import { useRoleName } from './useRoleName';

export default function PersonRoleSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { roles } = useSecurity();
  const roleName = useRoleName();
  const person = personOf(sheet.id);
  const [role, setRole] = useState(person?.role ?? '');
  if (!person) return null;
  const save = () => {
    patchPerson(person.id, { role });
    toast.success(t('access.roleGiven', { name: person.name, role: roleName(roles.find((r) => r.id === role)!) }));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" description={person.name} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={role === person.role} />}>
      <ChoiceChips label={t('access.roleTitle')} value={role} onChange={setRole} options={roles.filter((r) => r.id !== OWNER).map((r) => ({ value: r.id, label: roleName(r) }))} />
    </LayerSheet>
  );
}
