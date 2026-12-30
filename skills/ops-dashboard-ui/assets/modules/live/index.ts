import type { AppModule } from '@/app/module';
import { retryLazy } from '@/lib/retryLazy';
import { SheetLock } from './SheetLock';
import { startLive } from './live';
import { openBroadcast } from './transport';

startLive(openBroadcast());

const live: AppModule = {
  id: 'live',
  TopBar: retryLazy(() => import('./LivePanel')),
  Overlay: retryLazy(() => import('./Presence')),
  SheetFrame: SheetLock,
};

export default live;
