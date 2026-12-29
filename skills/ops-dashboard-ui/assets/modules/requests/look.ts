import type { StatusTone } from '@/components/ops';
import type { Priority, Stage, TierId } from './types';

export const STAGE_TONE: Record<Stage, StatusTone> = { new: 'info', contacted: 'warning', visit: 'brand', quoted: 'info', approved: 'success', closed: 'success', cancelled: 'gray' };
export const TIER_TONE: Record<TierId, StatusTone> = { strong: 'success', good: 'info', medium: 'warning', weak: 'gray' };
export const PRIORITY_TONE: Record<Priority, StatusTone> = { high: 'danger', normal: 'gray', low: 'gray' };
export const CHIP = 'rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground';
