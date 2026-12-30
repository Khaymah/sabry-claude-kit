import ScrollText from 'lucide-react/dist/esm/icons/scroll-text.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';

const rules: AppModule = {
  id: 'rules',
  pages: [{ id: 'rules', labelKey: 'rules.title', path: '/rules', icon: ScrollText, section: 'team', sectionLabelKey: 'app.sectionTeam', Component: retryLazy(() => import('./RulesPage')), skeleton: { body: 'blocks' } }],
  sheets: {
    rule: { View: sheetView(() => import('./RuleSheet')), edits: 'rule' },
    ruleReaders: { View: sheetView(() => import('./ReadersSheet')) },
  },
  Overlay: retryLazy(() => import('./RulesBadge')),
};

export default rules;
