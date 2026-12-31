import FileText from 'lucide-react/dist/esm/icons/file-text.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';

const documents: AppModule = {
  id: 'documents',
  pages: [{ id: 'documents', labelKey: 'documents.title', path: '/documents', icon: FileText, section: 'data', sectionLabelKey: 'app.sectionData', Component: retryLazy(() => import('./DocumentsPage')), skeleton: { columns: 4 } }],
  sheets: {
    document: { View: sheetView(() => import('./DocumentSheet')), views: 'document' },
    documentForm: { View: sheetView(() => import('./DocumentForm')), edits: 'document' },
  },
};

export default documents;
