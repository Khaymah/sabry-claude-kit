import ShieldCheck from 'lucide-react/dist/esm/icons/shield-check.mjs';
import type { AppModule } from '@/app/module';
import { sheetView } from '@/app/sheetView';
import { retryLazy } from '@/lib/retryLazy';
import { AccessGate } from './AccessGate';
import './grants';

const access: AppModule = {
  id: 'access',
  pages: [{ id: 'access', labelKey: 'access.title', path: '/access', icon: ShieldCheck, section: 'system', sectionLabelKey: 'app.sectionSystem', Component: retryLazy(() => import('./AccessPage')), skeleton: { tabs: 3, body: 'blocks' } }],
  sheets: {
    role: { View: sheetView(() => import('./RoleSheet')), edits: 'role' },
    personRole: { View: sheetView(() => import('./PersonRoleSheet')), edits: 'person' },
    password: { View: sheetView(() => import('./PasswordSheet')) },
    twoStep: { View: sheetView(() => import('./TwoStepSheet')) },
  },
  Gate: AccessGate,
  Account: retryLazy(() => import('./Account')),
};

export default access;
