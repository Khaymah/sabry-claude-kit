import { useTranslation } from 'react-i18next';
import type { Person } from '@/app/directory';
import { Avatar } from '@/components/ops';
import { cn } from '@/lib/utils';

const DOT = { active: 'bg-success', invited: 'bg-warning', stopped: 'bg-destructive' } as const;

export function PersonFace({ person }: { person: Person }) {
  const { t } = useTranslation();
  const state = person.invited ? 'invited' : person.active ? 'active' : 'stopped';
  const label = t(`people.state.${state}`);
  return (
    <span className="relative size-9 shrink-0">
      <Avatar name={person.name} size="size-full" />
      <span role="img" aria-label={label} title={label} className={cn('absolute -bottom-0.5 -end-0.5 size-3 rounded-full border-2 border-card', DOT[state])} />
    </span>
  );
}
