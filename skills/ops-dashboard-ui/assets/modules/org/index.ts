import Network from 'lucide-react/dist/esm/icons/network.mjs';
import type { AppModule } from '@/app/module';
import { retryLazy } from '@/lib/retryLazy';
import './styles.css';

const org: AppModule = {
  id: 'org',
  pages: [{ id: 'team', labelKey: 'org.title', path: '/team', icon: Network, section: 'team', sectionLabelKey: 'app.sectionTeam', Component: retryLazy(() => import('./TeamPage')), skeleton: { columns: 5 } }],
};

export default org;
