import { lazy } from 'react';
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.mjs';
import type { AppModule } from '@/app/module';

const trash: AppModule = {
  id: 'trash',
  pages: [{ id: 'trash', labelKey: 'trash.title', path: '/trash', icon: Trash2, section: 'system', sectionLabelKey: 'app.sectionSystem', Component: lazy(() => import('./TrashPage')), skeleton: { columns: 5 } }],
};

export default trash;
