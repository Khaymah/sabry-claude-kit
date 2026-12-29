import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Field, TEXTAREA_CLASS } from '@/components/page';
import { submit } from '@/lib/submit';
import { patchRequest } from './store';

export default function CommentSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const save = () => {
    patchRequest(sheet.id, {}, 'comment', text.trim());
    toast.success(t('requests.saved'));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} disabled={!text.trim()} />}>
      <Field label={t('requests.comment')}><textarea id="rc-text" rows={4} maxLength={1000} className={TEXTAREA_CLASS} value={text} onChange={(e) => setText(e.target.value)} /></Field>
    </LayerSheet>
  );
}
