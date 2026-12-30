import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useNewBuild } from '@/lib/newBuild';

export function NewBuildNotice() {
  const { t } = useTranslation();
  const newBuild = useNewBuild();
  useEffect(() => {
    if (newBuild) toast.info(t('app.newVersion'), { id: 'new-version', duration: Infinity, action: { label: t('connection.reload'), onClick: () => window.location.reload() } });
  }, [newBuild, t]);
  return null;
}
