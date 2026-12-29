import { useTranslation } from 'react-i18next';
import type { Role } from './roles';

export function useRoleName() {
  const { t } = useTranslation();
  return (role: Role) => role.name ?? t(`access.role.${role.id}`);
}
