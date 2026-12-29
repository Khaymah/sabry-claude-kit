import { lazy } from 'react';
import ScrollText from 'lucide-react/dist/esm/icons/scroll-text.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';

const rules: AppModule = {
  id: 'rules',
  pages: [{ id: 'rules', labelKey: 'rules.title', path: '/rules', icon: ScrollText, section: 'team', sectionLabelKey: 'app.sectionTeam', Component: lazy(() => import('./RulesPage')), skeleton: { body: 'blocks' } }],
  sheets: {
    rule: { View: sheetView(() => import('./RuleSheet')), edits: 'rule' },
    ruleReaders: { View: sheetView(() => import('./ReadersSheet')) },
  },
  Overlay: lazy(() => import('./RulesBadge')),
};

export default rules;
