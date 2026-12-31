import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import FileText from 'lucide-react/dist/esm/icons/file-text.mjs';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import { nameOf } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { RowActionsMenu } from '@/components/shared';
import { SmartTable } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { ago, formatDateTime, formatNumber } from '@/lib/formatDate';
import { useNow } from '@/lib/useNow';
import { visibleProse } from '@/lib/visible';
import { latest, removeDocument, useDocuments, type MarkdownDocument } from './store';

export default function DocumentsPage() {
  const { t } = useTranslation();
  const now = useNow(60_000);
  const documents = useDocuments();
  const remove = (document: MarkdownDocument) => {
    const undo = removeDocument(document);
    toast(t('documents.deleted', { name: document.name }), { action: { label: t('common.undo'), onClick: undo } });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <SmartTable<MarkdownDocument>
        id="documents"
        rows={documents}
        rowKey={(document) => document.id}
        sort={{ id: 'at', dir: 'DESC' }}
        onOpen={(document) => openSheet('document', document.id, document.name)}
        emptyText={t('documents.empty')}
        columns={[
          {
            id: 'name',
            label: t('documents.name'),
            value: (document) => document.name,
            cell: (document) => (
              <span className="flex items-center gap-1.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-primary-text"><FileText className="size-3.5" aria-hidden /></span>
                <bdi className="font-medium whitespace-normal text-strong">{visibleProse(document.name)}</bdi>
              </span>
            ),
          },
          { id: 'version', label: t('documents.version'), value: (document) => latest(document).version, cell: (document) => <bdi className="tabular-nums">{formatNumber(latest(document).version)}</bdi> },
          { id: 'by', label: t('documents.by'), value: (document) => nameOf(latest(document).by), cell: (document) => nameOf(latest(document).by) },
          { id: 'at', label: t('documents.at'), value: (document) => latest(document).at, cell: (document) => <bdi title={formatDateTime(new Date(latest(document).at).toISOString())}>{ago(latest(document).at, now)}</bdi> },
        ]}
        action={<Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('documentForm', 'new', t('documents.create'))}><Plus aria-hidden />{t('documents.create')}</Button>}
        actions={(document) => (
          <RowActionsMenu
            actions={[
              { id: 'open', label: t('documents.read'), onSelect: () => openSheet('document', document.id, document.name) },
              { id: 'edit', label: t('common.edit'), onSelect: () => openSheet('documentForm', document.id, t('documents.edit')) },
              { id: 'delete', label: t('common.delete'), tone: 'danger', separatorBefore: true, onSelect: () => remove(document) },
            ]}
          />
        )}
      />
    </div>
  );
}
