import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Avatar, Block, DetailRow, DetailRows, PhoneLinks, StatusBadge } from '@/components/ops';
import { Field, FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { formatDate } from '@/lib/formatDate';
import { submit } from '@/lib/submit';
import { LayerSheet } from './LayerSheet';
import { SheetFooter } from './SheetFooter';
import { useAccess } from './access';
import { addPerson, patchPerson, personOf, useDirectory, type Person } from './directory';
import { closeSheet, openSheet, type OpenSheet } from './sheets';

const TONE = { active: 'success', invited: 'info', stopped: 'danger' } as const;
const stateOf = (p: Person) => (p.invited ? 'invited' : p.active ? 'active' : 'stopped');

export function PersonBadge({ person }: { person: Person }) {
  const { t } = useTranslation();
  const state = stateOf(person);
  return <StatusBadge tone={TONE[state]}>{t(`people.state.${state}`)}</StatusBadge>;
}

export function PersonSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { can } = useAccess();
  const person = people.find((p) => p.id === sheet.id);
  if (!person) return null;
  const team = people.filter((p) => p.boss === person.id);
  const boss = personOf(person.boss);
  const link = (p: Person) => <button type="button" onClick={() => openSheet('person', p.id, p.name)} className="min-h-6 rounded text-primary-text underline-offset-4 hover:underline">{p.name}</button>;
  return (
    <LayerSheet
      sheet={sheet}
      size="md"
      expandable
      title={person.name}
      description={`${person.title} · ${person.dept}`}
      leading={<Avatar name={person.name} size="size-11 text-base" />}
      headerContent={<div className="mt-1.5 flex flex-wrap items-center gap-1.5"><PersonBadge person={person} /><PhoneLinks phone={person.phone} /></div>}
      footer={can('people.edit') && person.level > 0 ? (
        <>
          <Button variant="outline" onClick={() => { patchPerson(person.id, { active: !person.active }); toast.success(t(person.active ? 'people.stopped' : 'people.started', { name: person.name })); }}>{t(person.active ? 'people.stop' : 'people.start')}</Button>
          <Button aria-haspopup="dialog" onClick={() => openSheet('personForm', person.id, t('people.edit'))}>{t('common.edit')}</Button>
        </>
      ) : null}
    >
      <div className="flex flex-col gap-2.5">
        <Block title={t('people.details')}>
          <DetailRows>
            <DetailRow label={t('people.code')}><bdi>{person.code}</bdi></DetailRow>
            <DetailRow label={t('people.email')}><bdi dir="ltr" className="break-all">{person.email}</bdi></DetailRow>
            <DetailRow label={t('people.boss')}>{boss ? link(boss) : t('people.top')}</DetailRow>
            <DetailRow label={t('people.joined')}><bdi>{formatDate(person.joined)}</bdi></DetailRow>
          </DetailRows>
        </Block>
        {team.length ? (
          <Block title={t('people.team')} aside={<bdi className="text-xs text-muted-foreground">{team.length}</bdi>}>
            <ul className="m-0 flex list-none flex-col p-0">{team.map((p) => <li key={p.id} className="flex min-h-10 items-center gap-2 border-b border-row-line text-sm last:border-0"><Avatar name={p.name} size="size-7" />{link(p)}<span className="ms-auto text-xs text-muted-foreground">{p.title}</span></li>)}</ul>
          </Block>
        ) : null}
      </div>
    </LayerSheet>
  );
}

export function PersonFormSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const saved = people.find((p) => p.id === sheet.id);
  const bosses = people.filter((p) => p.active && !p.invited && p.level < 3 && p.id !== saved?.id);
  const [form, setForm] = useState({ name: saved?.name ?? '', title: saved?.title ?? '', email: saved?.email ?? '', phone: saved?.phone ?? '', boss: saved?.boss ?? '' });
  const [tried, setTried] = useState(false);
  const boss = bosses.find((p) => p.id === form.boss);
  const wrong = {
    name: form.name.trim().length < 2,
    email: !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()) || people.some((p) => p.id !== saved?.id && p.email.toLowerCase() === form.email.trim().toLowerCase()),
    boss: !boss,
  };
  const text = (key: 'name' | 'title' | 'email' | 'phone', ltr = false) => (
    <Field label={t(`people.${key}`)} hint={tried && key in wrong && wrong[key as 'name'] ? t(`people.wrong.${key}`) : undefined}>
      <input id={`pf-${key}`} dir={ltr ? 'ltr' : undefined} maxLength={80} aria-invalid={tried && key in wrong && wrong[key as 'name'] ? true : undefined} className={FIELD_CLASS} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </Field>
  );
  const save = () => {
    setTried(true);
    if (wrong.name || wrong.email || !boss) return;
    const input = { name: form.name.trim(), title: form.title.trim() || t('people.member'), email: form.email.trim(), phone: form.phone.trim(), boss: boss.id };
    if (saved) patchPerson(saved.id, input);
    else addPerson({ ...input, dept: boss.dept, role: 'member', level: Math.min(3, boss.level + 1) });
    toast.success(t(saved ? 'people.saved' : 'people.invited', { name: input.name }));
    closeSheet(sheet.key);
  };
  return (
    <LayerSheet sheet={sheet} size="sm" onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} label={saved ? undefined : t('people.invite')} />}>
      <div className="flex flex-col gap-2.5">
        {text('name')}
        {text('title')}
        {text('email', true)}
        {text('phone', true)}
        <Field label={t('people.boss')} hint={tried && wrong.boss ? t('people.wrong.boss') : undefined}>
          <select id="pf-boss" className={FIELD_CLASS} value={form.boss} aria-invalid={tried && wrong.boss ? true : undefined} onChange={(e) => setForm({ ...form, boss: e.target.value })}>
            <option value="">{t('people.pickBoss')}</option>
            {bosses.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.title}</option>)}
          </select>
        </Field>
      </div>
    </LayerSheet>
  );
}
