import CircleHelp from 'lucide-react/dist/esm/icons/circle-question-mark.mjs';
import Sparkles from 'lucide-react/dist/esm/icons/sparkles.mjs';
import type { AppModule } from '@/app/module';
import { retryLazy } from '@/lib/retryLazy';
import './styles.css';

const help: AppModule = {
  id: 'help',
  pages: [
    { id: 'help', labelKey: 'help.title', path: '/help', icon: CircleHelp, section: 'help', sectionLabelKey: 'app.sectionHelp', Component: retryLazy(() => import('./HelpPage')), skeleton: { body: 'blocks' } },
    { id: 'news', labelKey: 'help.news', path: '/news', icon: Sparkles, section: 'help', sectionLabelKey: 'app.sectionHelp', Component: retryLazy(() => import('./NewsPage')), skeleton: { body: 'blocks' } },
  ],
  Overlay: retryLazy(() => import('./NewsBadge')),
};

export default help;
