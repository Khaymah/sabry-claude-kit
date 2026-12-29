import i18n from '@/i18n';
import { defineSet } from '@/app/datasets';
import { getPeople, nameOf, type Person } from '@/app/directory';

export const peopleSet = defineSet<Person>({
  id: 'people', titleKey: 'dataIo.people', whatKey: 'dataIo.peopleWhat', date: 'joined', rows: getPeople,
  columns: [
    { id: 'code', labelKey: 'people.code', of: (p) => p.code },
    { id: 'name', labelKey: 'people.name', of: (p) => p.name },
    { id: 'title', labelKey: 'people.title', kind: 'pick', of: (p) => p.title },
    { id: 'dept', labelKey: 'dataIo.dept', kind: 'pick', of: (p) => p.dept },
    { id: 'phone', labelKey: 'people.phone', of: (p) => p.phone },
    { id: 'email', labelKey: 'people.email', of: (p) => p.email },
    { id: 'joined', labelKey: 'people.joined', kind: 'date', of: (p) => new Date(`${p.joined}T00:00`) },
    { id: 'boss', labelKey: 'people.boss', kind: 'pick', off: true, of: (p) => (p.boss ? nameOf(p.boss) : '') },
    { id: 'state', labelKey: 'dataIo.state', kind: 'pick', off: true, of: (p) => i18n.t(`people.state.${p.invited ? 'invited' : p.active ? 'active' : 'stopped'}`) },
  ],
});
