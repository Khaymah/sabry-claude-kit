import { lazy } from 'react';
import type { AppModule } from '@/app/module';
import { SheetLock } from './SheetLock';
import { startLive } from './live';
import { openBroadcast } from './transport';

startLive(openBroadcast());

const live: AppModule = {
  id: 'live',
  TopBar: lazy(() => import('./LivePanel')),
  Overlay: lazy(() => import('./Presence')),
  SheetFrame: SheetLock,
};

export default live;
