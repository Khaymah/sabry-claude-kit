import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { closeSheet, type OpenSheet } from './sheets';

export function SheetFooter({ sheet, label, disabled }: { sheet: OpenSheet; label?: string; disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <Button type="button" variant="outline" onClick={() => closeSheet(sheet.key)}>{t('common.cancel')}</Button>
      <Button type="submit" disabled={disabled}>{label ?? t('common.save')}</Button>
    </>
  );
}
