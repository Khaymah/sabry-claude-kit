import type { StatusTone } from '@/components/ops';
import type { RecordStatus } from './mockApi';

export const STATUS_TONE: Record<RecordStatus, StatusTone> = {
  new: 'brand',
  active: 'info',
  done: 'success',
  blocked: 'danger',
};
