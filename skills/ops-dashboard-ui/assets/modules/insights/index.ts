import { lazy } from 'react';
import ChartColumn from 'lucide-react/dist/esm/icons/chart-column.mjs';
import type { AppModule } from '@/app/module';

const insights: AppModule = {
  id: 'insights',
  pages: [{ id: 'insights', labelKey: 'insights.title', path: '/insights', icon: ChartColumn, section: 'work', sectionLabelKey: 'app.sectionWork', Component: lazy(() => import('./InsightsPage')), skeleton: { body: 'home' } }],
};

export default insights;
