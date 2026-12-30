import ChartColumn from 'lucide-react/dist/esm/icons/chart-column.mjs';
import type { AppModule } from '@/app/module';
import { retryLazy } from '@/lib/retryLazy';

const insights: AppModule = {
  id: 'insights',
  pages: [{ id: 'insights', labelKey: 'insights.title', path: '/insights', icon: ChartColumn, section: 'work', sectionLabelKey: 'app.sectionWork', Component: retryLazy(() => import('./InsightsPage')), skeleton: { body: 'home' } }],
};

export default insights;
