import { useEffect } from 'react';
import { setBadge } from '@/app/badges';
import { useMe } from '@/app/directory';
import { readFor, useUnseen } from './seen';

export default function NewsBadge() {
  const { id } = useMe();
  const unseen = useUnseen();
  useEffect(() => readFor(id), [id]);
  useEffect(() => setBadge('news', unseen), [unseen]);
  return null;
}
