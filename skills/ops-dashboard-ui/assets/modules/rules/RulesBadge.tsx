import { useEffect } from 'react';
import { setBadge } from '@/app/badges';
import { useMe } from '@/app/directory';
import { needsAck, useRules } from './store';

export default function RulesBadge() {
  const self = useMe();
  const waiting = useRules().rules.filter((r) => needsAck(r, self)).length;
  useEffect(() => setBadge('rules', waiting), [waiting]);
  return null;
}
