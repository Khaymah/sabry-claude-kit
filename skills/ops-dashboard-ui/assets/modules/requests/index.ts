import ClipboardList from 'lucide-react/dist/esm/icons/clipboard-list.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';
import { requestSet, requestTarget } from './dataset';

const requests: AppModule = {
  id: 'requests',
  pages: [{ id: 'requests', labelKey: 'requests.title', path: '/requests', icon: ClipboardList, section: 'data', sectionLabelKey: 'app.sectionData', Component: retryLazy(() => import('./RequestsPage')), skeleton: { columns: 8 } }],
  sheets: {
    request: { View: sheetView(() => import('./RequestSheet')), views: 'request' },
    requestForm: { View: sheetView(() => import('./RequestFormSheet')), edits: 'request' },
    requestAssign: { View: sheetView(() => import('./AssignSheet')) },
    requestQuote: { View: sheetView(() => import('./QuoteSheet')), edits: 'request' },
    requestVisit: { View: sheetView(() => import('./VisitSheet')) },
    requestComment: { View: sheetView(() => import('./CommentSheet')) },
  },
  datasets: [requestSet],
  targets: [requestTarget],
  Overlay: retryLazy(() => import('./RequestsBadge')),
};

export default requests;
