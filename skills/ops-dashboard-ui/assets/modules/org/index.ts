import { lazy } from 'react';
import Network from 'lucide-react/dist/esm/icons/network.mjs';
import type { AppModule } from '@/app/module';
import './styles.css';

const org: AppModule = {
  id: 'org',
  pages: [{ id: 'team', labelKey: 'org.title', path: '/team', icon: Network, section: 'team', sectionLabelKey: 'app.sectionTeam', Component: lazy(() => import('./TeamPage')), skeleton: { columns: 5 } }],
};

export default org;
