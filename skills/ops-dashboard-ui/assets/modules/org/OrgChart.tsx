import { useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.mjs';
import { useAccess } from '@/app/access';
import { useDirectory, useMe, type Person } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { cn } from '@/lib/utils';
import { PersonFace } from './PersonFace';
import { PersonMenu } from './PersonMenu';
import { ZOOM, moveWithUndo } from './move';
import { buildTree, canPlace, parentOf, teamOf, type OrgNode } from './orgTree';
import { useCardDrag } from './useCardDrag';

export interface OrgChartProps {
  zoom: number;
  onZoom: (zoom: number) => void;
  closed: Set<string>;
  onToggle: (id: string) => void;
  match: (person: Person) => boolean;
  filtering: boolean;
}

const clamp = (z: number) => Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round(z * 100) / 100));

export function OrgChart({ zoom, onZoom, closed, onToggle, match, filtering }: OrgChartProps) {
  const { t, i18n } = useTranslation();
  const { people } = useDirectory();
  const self = useMe();
  const { can } = useAccess();
  const edit = can('people.edit');
  const canvas = useRef<HTMLDivElement | null>(null);
  const inner = useRef<HTMLDivElement | null>(null);
  const person = (id: string) => people.find((p) => p.id === id)!;
  const { held, handlers } = useCardDrag({
    canvas,
    inner,
    zoom,
    targetsOf: (id) => ({ home: parentOf(people, person(id))?.id ?? null, teams: edit ? people.filter((x) => canPlace(people, person(id), x)).map((x) => x.id) : [] }),
    onDrop: (id, team) => {
      moveWithUndo(person(id), person(team));
      if (closed.has(team)) onToggle(team);
    },
    whyNot: (id) => (edit ? t('org.nowhere', { name: person(id).name }) : t('org.readOnly')),
  });

  useLayoutEffect(() => {
    const box = canvas.current;
    const chart = inner.current;
    if (!box || !chart) return;
    if (zoom === 0) onZoom(clamp(Math.min(1, (box.clientWidth - 24) / (chart.scrollWidth || 1))));
    else box.scrollLeft = ((box.scrollWidth - box.clientWidth) / 2) * (i18n.dir() === 'rtl' ? -1 : 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom === 0]);

  useEffect(() => {
    const box = canvas.current;
    if (!box) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      onZoom(clamp((zoom || 1) - Math.sign(event.deltaY) * 0.08));
    };
    box.addEventListener('wheel', wheel, { passive: false });
    return () => box.removeEventListener('wheel', wheel);
  }, [zoom, onZoom]);

  const card = (p: Person) => (
    <div data-person={p.id} className={cn('org-card relative flex w-[210px] items-start gap-2 rounded-2xl border bg-card p-2 text-start transition-[opacity,border-color] hover:border-primary-text/60', p.id === self.id ? 'border-primary-text' : 'border-input', filtering && !match(p) && 'opacity-25', held?.id === p.id && 'org-hole')}>
      <PersonFace person={p} />
      <button type="button" data-no-tip onClick={() => openSheet('person', p.id, p.name)} className="flex min-w-0 flex-1 flex-col text-start after:absolute after:inset-0 after:rounded-2xl">
        <span className="w-full truncate text-sm font-semibold text-strong">{p.name}</span>
        <span className="w-full truncate text-xs text-muted-foreground">{p.title}</span>
        <span className="mt-0.5 w-full truncate text-xs text-muted-foreground">{p.dept}</span>
      </button>
      <span data-no-drag className="relative z-[1]"><PersonMenu person={p} /></span>
    </div>
  );

  const branch = ({ user, children }: OrgNode<Person>) => {
    const team = teamOf(people, user.id);
    const shut = closed.has(user.id);
    const stack = children.every((c) => !c.children.length);
    const joining = held?.over === user.id;
    const open = Boolean(held && canPlace(people, person(held.id), user));
    const slot = joining && stack && !shut ? <li key="slot" aria-hidden className="org-branch"><span className="org-slot">{person(held.id).name}</span></li> : null;
    return (
      <li key={user.id} data-team={user.id} className={cn('org-branch', open && 'org-open', joining && 'org-joining')}>
        {card(user)}
        {children.length ? (
          <>
            <button type="button" data-no-drag data-inline aria-expanded={!shut} aria-label={t(shut ? 'org.openTeam' : 'org.closeTeam', { name: user.name })} onClick={() => onToggle(user.id)} className="relative z-[2] -mt-2.5 inline-flex h-6 items-center gap-1 rounded-full border border-input bg-popover px-2 text-xs text-muted-foreground hover:text-strong">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              <bdi className="tabular-nums">{team.filter((p) => p.active && !p.invited).length} / {team.length}</bdi>
              <ChevronDown aria-hidden className={cn('size-3.5 transition-transform', !shut && 'rotate-180')} />
            </button>
            {shut ? null : <ul className={cn('org-kids tab-enter', stack && 'org-stack')}>{children.map(branch)}{slot}</ul>}
          </>
        ) : slot ? <ul className="org-kids org-stack">{slot}</ul> : null}
      </li>
    );
  };

  return (
    <div ref={canvas} {...handlers} className={cn('org-canvas min-h-[380px] flex-1 select-none overflow-auto rounded-[20px] border border-border', held && 'is-dragging')}>
      <div ref={inner} style={{ zoom: zoom || 1, visibility: zoom === 0 ? 'hidden' : undefined }} className="flex w-max min-w-full justify-center p-4">
        <ul className="org-root">{buildTree(people).map(branch)}</ul>
      </div>
    </div>
  );
}
