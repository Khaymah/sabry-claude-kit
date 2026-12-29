import { useTranslation } from 'react-i18next';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { useDirectory, useMe, type Person } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { cn } from '@/lib/utils';
import type { OrgChartProps } from './OrgChart';
import { PersonFace } from './PersonFace';
import { PersonMenu } from './PersonMenu';
import { buildTree, teamOf, type OrgNode } from './orgTree';

export function PeopleTree({ closed, onToggle, match, filtering }: Omit<OrgChartProps, 'zoom' | 'onZoom'>) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const self = useMe();
  const wanted = (node: OrgNode<Person>): boolean => !filtering || match(node.user) || node.children.some(wanted);
  const branch = (node: OrgNode<Person>) => {
    if (!wanted(node)) return null;
    const { user, children } = node;
    const shut = !filtering && closed.has(user.id);
    return (
      <li key={user.id}>
        <div className={cn('flex min-h-14 items-center gap-2 rounded-xl border bg-card px-2 py-1.5', user.id === self.id ? 'border-primary-text' : 'border-border', filtering && !match(user) && 'opacity-45')}>
          <button type="button" onClick={() => openSheet('person', user.id, user.name)} className="flex min-w-0 flex-1 items-center gap-2 text-start">
            <PersonFace person={user} />
            <span className="flex min-w-0 flex-1 flex-col"><span className="text-sm font-semibold leading-5 text-strong">{user.name}</span><span className="text-xs leading-4 text-muted-foreground">{user.title}</span></span>
          </button>
          {children.length ? (
            <button type="button" aria-expanded={!shut} aria-label={t(shut ? 'org.openTeam' : 'org.closeTeam', { name: user.name })} onClick={() => onToggle(user.id)} className="flex h-9 shrink-0 items-center gap-1 rounded-lg bg-muted px-2 text-xs text-foreground">
              <bdi className="tabular-nums">{teamOf(people, user.id).length}</bdi>
              <ChevronDown className={cn('size-4 transition-transform', !shut && 'rotate-180')} aria-hidden />
            </button>
          ) : null}
          <PersonMenu person={user} />
        </div>
        {children.length && !shut ? <ul className="tree-kids">{children.map(branch)}</ul> : null}
      </li>
    );
  };
  return <ul className="m-0 flex list-none flex-col gap-1.5 p-0">{buildTree(people).map(branch)}</ul>;
}
