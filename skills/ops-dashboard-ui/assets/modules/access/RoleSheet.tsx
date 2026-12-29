import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { LayerSheet } from '@/app/LayerSheet';
import { SheetFooter } from '@/app/SheetFooter';
import { useDirectory } from '@/app/directory';
import { NAV_SECTIONS } from '@/app/nav';
import { closeSheet, type OpenSheet } from '@/app/sheets';
import { Block } from '@/components/ops';
import { Field, FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { newId } from '@/lib/store';
import { submit } from '@/lib/submit';
import { FIRST_ROLES, OWNER, PERMS, nameProblem, type Role } from './roles';
import { removeRole, saveRole, useSecurity } from './store';
import { useRoleName } from './useRoleName';

const PAGES = NAV_SECTIONS.flatMap((s) => s.items);
const ALL = PAGES.map((p) => p.id);
const sorted = (role: Role) => JSON.stringify({ name: role.name?.trim(), pages: role.pages && [...role.pages].sort(), perms: [...role.perms].sort() });

export default function RoleSheet({ sheet }: { sheet: OpenSheet }) {
  const { t } = useTranslation();
  const { roles } = useSecurity();
  const { people } = useDirectory();
  const roleName = useRoleName();
  const saved = roles.find((r) => r.id === sheet.id);
  const [role, setRole] = useState<Role>(() => saved ?? { ...FIRST_ROLES.find((r) => r.id === 'member')!, id: newId('r'), name: '', custom: true });
  const holders = people.filter((p) => p.role === role.id);
  const pages = role.pages ?? ALL;
  const problem = role.custom ? nameProblem(roles.filter((r) => r.id !== role.id).map(roleName), role.name ?? '') : null;
  if (saved?.id === OWNER) return <LayerSheet sheet={sheet} size="sm"><p className="m-0 text-sm text-muted-foreground">{t('access.ownerFixed')}</p></LayerSheet>;
  const setPages = (next: string[]) => setRole({ ...role, pages: next.length === ALL.length ? null : next });
  const save = () => {
    saveRole({ ...role, ...(role.custom ? { name: role.name!.trim() } : {}) });
    toast.success(t('access.roleSaved', { name: roleName(role).trim() }));
    closeSheet(sheet.key);
  };
  const remove = () => {
    const undo = removeRole(saved!);
    toast(t('access.roleDeleted', { count: holders.length, name: roleName(saved!) }), { action: { label: t('common.undo'), onClick: undo } });
    closeSheet(sheet.key);
  };
  const first = FIRST_ROLES.find((r) => r.id === role.id);
  return (
    <LayerSheet sheet={sheet} size="md" description={saved ? t('access.holders', { count: holders.length }) : undefined} onSubmit={submit(save)} footer={<SheetFooter sheet={sheet} label={saved ? undefined : t('access.createRole')} disabled={Boolean(problem) || !pages.length || (saved ? sorted(saved) === sorted(role) : false)} />}>
      <div className="flex flex-col gap-3">
        {role.custom ? <Field label={t('access.roleName')} hint={role.name && problem ? t(`access.wrong.role.${problem}`) : undefined}><input id="ro-name" maxLength={30} aria-invalid={role.name && problem ? true : undefined} className={FIELD_CLASS} value={role.name} onChange={(e) => setRole({ ...role, name: e.target.value })} /></Field> : null}
        <Block title={t('access.perms')}>
          {PERMS.map((g) => (
            <fieldset key={g.id} className="m-0 border-0 p-0">
              <legend className="p-0 text-xs font-medium text-muted-foreground">{t(`access.group.${g.id}`)}</legend>
              {g.perms.map((p) => (
                <label key={p} htmlFor={`pe-${p}`} className="flex min-h-12 cursor-pointer items-center justify-between gap-3 border-b border-row-line py-1.5 text-sm last:border-0">
                  <span className="min-w-0"><span className="block text-strong">{t(`access.perm.${p.replace('.', '_')}.label`)}</span><span className="block text-[13px] text-muted-foreground">{t(`access.perm.${p.replace('.', '_')}.hint`)}</span></span>
                  <Switch id={`pe-${p}`} checked={role.perms.includes(p)} onCheckedChange={(on) => setRole({ ...role, perms: on ? [...role.perms, p] : role.perms.filter((x) => x !== p) })} />
                </label>
              ))}
            </fieldset>
          ))}
        </Block>
        <Block title={t('access.pages')} aside={<Button type="button" size="sm" variant="ghost" onClick={() => setPages(pages.length === ALL.length ? [] : ALL)}>{t(pages.length === ALL.length ? 'access.noPages' : 'access.allPages')}</Button>}>
          <div className="grid grid-cols-2 gap-x-3">
            {PAGES.map((p) => <label key={p.id} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm"><input type="checkbox" className="size-4 shrink-0" checked={pages.includes(p.id)} onChange={(e) => setPages(e.target.checked ? ALL.filter((x) => x === p.id || pages.includes(x)) : pages.filter((x) => x !== p.id))} />{t(p.labelKey)}</label>)}
          </div>
          {pages.length ? null : <p role="alert" className="m-0 text-sm text-danger-text">{t('access.wrong.pages')}</p>}
        </Block>
        {saved?.custom ? <Button type="button" variant="destructive" size="sm" className="h-9 self-start" onClick={remove}>{t('access.deleteRole')}</Button> : null}
        {first && sorted(first) !== sorted(role) ? <Button type="button" variant="ghost" size="sm" className="h-9 self-start" onClick={() => setRole(first)}>{t('smart.restore')}</Button> : null}
      </div>
    </LayerSheet>
  );
}
