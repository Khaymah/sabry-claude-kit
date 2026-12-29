import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useAccess } from '@/app/access';
import { NAV_SECTIONS } from '@/app/nav';
import { Button } from '@/components/ui/button';

export function GoTo({ page, label }: { page?: string; label?: string }) {
  const { t } = useTranslation();
  const { sees } = useAccess();
  const navigate = useNavigate();
  const item = NAV_SECTIONS.flatMap((s) => s.items).find((x) => x.path === page);
  if (!item || !sees(item.id)) return null;
  return <Button size="sm" variant="outline" className="shrink-0 self-start" onClick={() => navigate(item.path)}>{label ?? t('help.open')}</Button>;
}
