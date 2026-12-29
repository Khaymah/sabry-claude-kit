import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import Plus from 'lucide-react/dist/esm/icons/plus.mjs';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import { PersonBadge } from '@/app/PersonSheets';
import { nameOf, useDirectory, type Person } from '@/app/directory';
import { openSheet } from '@/app/sheets';
import { Avatar, StatusBadge } from '@/components/ops';
import { Field, FIELD_CLASS, SectionCard, useUrlTab } from '@/components/page';
import { PageTabs } from '@/components/shared';
import { SmartTable } from '@/components/smart';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { submit } from '@/lib/submit';
import { ALL_PERMS, OWNER, roleOf } from './roles';
import { addNetwork, addressNow, changeIp, setMust, useSecurity } from './store';
import { useRoleName } from './useRoleName';

type Tab = 'accounts' | 'roles' | 'security';
const TABS: Tab[] = ['accounts', 'roles', 'security'];
const LIST = 'm-0 flex list-none flex-col gap-1.5 p-0';
const ROW = 'flex items-center gap-2 rounded-xl border border-border px-3 py-2 text-sm';

function Accounts() {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { roles, twoStep } = useSecurity();
  const roleName = useRoleName();
  const of = (p: Person) => roleName(roleOf(roles, p.role));
  return (
    <SmartTable<Person>
      id="accounts"
      rows={people}
      rowKey={(p) => p.id}
      group="none"
      sort={{ id: 'name', dir: 'ASC' }}
      onOpen={(p) => openSheet('person', p.id, p.name)}
      groups={[{ id: 'role', label: t('access.roleTitle'), of: (p) => ({ rank: roles.findIndex((r) => r.id === p.role), label: of(p) }) }]}
      action={<Button size="sm" className="h-8" aria-haspopup="dialog" onClick={() => openSheet('personForm', 'new', t('people.new'))}><Plus aria-hidden />{t('people.new')}</Button>}
      columns={[
        { id: 'name', label: t('people.name'), value: (p) => p.name, cell: (p) => <span className="flex items-center gap-2"><Avatar name={p.name} /><span className="flex flex-col"><span className="font-medium text-strong">{p.name}</span><span className="text-xs text-muted-foreground">{p.title}</span></span></span> },
        { id: 'state', label: t('access.state'), card: 'badge', value: (p) => (p.invited ? 1 : p.active ? 0 : 2), cell: (p) => <PersonBadge person={p} /> },
        { id: 'role', label: t('access.roleTitle'), value: of, cell: of },
        { id: 'username', label: t('access.kind.username'), value: (p) => p.username ?? '', cell: (p) => <bdi dir="ltr">{p.username ?? '—'}</bdi> },
        { id: 'code', label: t('people.code'), value: (p) => Number(p.code), cell: (p) => <bdi>{p.code}</bdi> },
        { id: 'two', label: t('access.twoStep'), value: (p) => (twoStep[p.id] ? 1 : 0), cell: (p) => <StatusBadge tone={twoStep[p.id] ? 'success' : 'gray'}>{t(twoStep[p.id] ? 'access.on' : 'access.off')}</StatusBadge> },
      ]}
      actions={(p) => (p.role === OWNER ? null : <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openSheet('personRole', p.id, t('access.changeRole'))}>{t('access.changeRole')}</Button>)}
    />
  );
}

function Roles() {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { roles } = useSecurity();
  const roleName = useRoleName();
  return (
    <SectionCard title={t('access.tabs.roles')} aside={<Button size="sm" className="h-9" aria-haspopup="dialog" onClick={() => openSheet('role', 'new', t('access.newRole'))}><Plus aria-hidden />{t('access.newRole')}</Button>}>
      <p className="m-0 text-sm text-muted-foreground">{t('access.rolesHint')}</p>
      <ul className="m-0 grid list-none gap-1.5 p-0 md:grid-cols-2">
        {roles.map((r) => (
          <li key={r.id}>
            <button type="button" aria-haspopup="dialog" onClick={() => openSheet('role', r.id, roleName(r))} className="flex w-full items-center gap-2 rounded-xl border border-border px-3 py-2.5 text-start text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 font-medium text-strong" data-wrap>{roleName(r)}{r.custom ? <StatusBadge tone="brand">{t('access.custom')}</StatusBadge> : null}</span>
                <span className="block text-[13px] text-muted-foreground">{r.id === OWNER ? t('access.everything') : t('access.permCount', { n: r.perms.length, all: ALL_PERMS.length })}</span>
              </span>
              <span className="shrink-0 text-[13px] text-muted-foreground">{t('access.holders', { count: people.filter((p) => p.role === r.id).length })}</span>
            </button>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function Security() {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { ip, must, roles } = useSecurity();
  const roleName = useRoleName();
  const [label, setLabel] = useState('');
  const [entry, setEntry] = useState('');
  const [problem, setProblem] = useState('');
  const covered = people.filter((p) => p.active && ip.roles.includes(p.role) && !ip.free.includes(p.id));
  const change = (next: Parameters<typeof changeIp>[0]) => {
    const failed = changeIp(next);
    if (failed) toast.error(t(`access.wrong.ip.${failed}`));
    else toast.success(t('access.saved'));
  };
  const add = () => {
    const failed = addNetwork(label, entry);
    setProblem(failed ? t(`access.wrong.entry.${failed}`) : '');
    if (failed) return;
    toast.success(t('access.networkAdded', { name: label.trim() }));
    setLabel('');
    setEntry('');
  };
  const flip = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  return (
    <div className="flex flex-col gap-2.5">
      <SectionCard title={t('access.networks')} aside={<Switch aria-label={t('access.networks')} checked={ip.on} onCheckedChange={(on) => change({ on })} />}>
        <p className="m-0 text-sm text-muted-foreground">{ip.on ? t('access.networksOn', { count: covered.length }) : t('access.networksOff')}</p>
        <ul className={LIST}>
          {ip.networks.map((n) => (
            <li key={n.id} className={ROW}>
              <span className="min-w-0 flex-1"><span className="block font-medium text-strong">{n.label}</span><bdi dir="ltr" className="text-[13px] text-muted-foreground">{n.entry}</bdi></span>
              <Button size="sm" variant="ghost" className="size-9 shrink-0 p-0" aria-label={t('access.dropNetwork', { name: n.label })} onClick={() => change({ networks: ip.networks.filter((x) => x.id !== n.id) })}><X aria-hidden /></Button>
            </li>
          ))}
        </ul>
        <form onSubmit={submit(add)} className="grid items-start gap-2 md:grid-cols-[1fr_1fr_auto]">
          <Field label={t('access.networkName')}><input id="net-name" maxLength={40} className={FIELD_CLASS} value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
          <Field label={t('access.networkEntry')} hint={problem || undefined}><input id="net-ip" dir="ltr" inputMode="decimal" aria-invalid={problem ? true : undefined} className={FIELD_CLASS} value={entry} onChange={(e) => { setEntry(e.target.value); setProblem(''); }} placeholder="203.0.113.0/24" /></Field>
          <Button type="submit" variant="outline" className="h-11 md:mt-6 md:h-10" disabled={label.trim().length < 2 || !entry.trim()}><Plus aria-hidden />{t('access.add')}</Button>
        </form>
        <p className="m-0 flex flex-wrap items-center justify-between gap-2 text-[13px] text-muted-foreground"><span>{t('access.youAreAt')} <bdi dir="ltr" className="text-foreground">{addressNow()}</bdi></span><Button type="button" size="sm" variant="outline" onClick={() => { setEntry(addressNow()); setProblem(''); }}>{t('access.useIt')}</Button></p>
      </SectionCard>
      <SectionCard title={t('access.whoIp')}>
        <p className="m-0 text-sm text-muted-foreground">{t('access.whoIpHint')}</p>
        <div className="grid grid-cols-2 gap-x-3 md:grid-cols-4">
          {roles.filter((r) => r.id !== OWNER).map((r) => <label key={r.id} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0" checked={ip.roles.includes(r.id)} onChange={(e) => change({ roles: flip(ip.roles, r.id, e.target.checked) })} />{roleName(r)}</label>)}
        </div>
        <Field label={t('access.exempt')}>
          <select id="ip-free" className={FIELD_CLASS} value="" disabled={!covered.length} onChange={(e) => change({ free: [...ip.free, e.target.value] })}>
            <option value="">{t('access.pickPerson')}</option>
            {covered.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.title}</option>)}
          </select>
        </Field>
        {ip.free.length ? <ul className={LIST}>{ip.free.map((id) => <li key={id} className={ROW}><span className="min-w-0 flex-1 text-strong">{nameOf(id)}</span><Button size="sm" variant="ghost" className="size-9 shrink-0 p-0" aria-label={t('access.dropExempt', { name: nameOf(id) })} onClick={() => change({ free: ip.free.filter((x) => x !== id) })}><X aria-hidden /></Button></li>)}</ul> : null}
      </SectionCard>
      <SectionCard title={t('access.mustTwo')}>
        <p className="m-0 text-sm text-muted-foreground">{t('access.mustTwoHint')}</p>
        <div className="grid grid-cols-2 gap-x-3 md:grid-cols-4">
          {roles.map((r) => <label key={r.id} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0" checked={must.includes(r.id)} onChange={(e) => { setMust(r.id, e.target.checked); toast.success(t('access.saved')); }} />{roleName(r)}</label>)}
        </div>
      </SectionCard>
    </div>
  );
}

export default function AccessPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useUrlTab<Tab>(TABS, 'accounts');
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <PageTabs<Tab> label={t('access.title')} active={tab} onSelect={setTab} tabs={TABS.map((id) => ({ id, label: t(`access.tabs.${id}`) }))} />
      {tab === 'accounts' ? <Accounts /> : tab === 'roles' ? <Roles /> : <Security />}
    </div>
  );
}
