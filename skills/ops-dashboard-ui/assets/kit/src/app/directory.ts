import { createStore, newId } from '@/lib/store';
import { say } from '@/lib/sample';

export interface Person {
  id: string;
  name: string;
  title: string;
  dept: string;
  role: string;
  level: number;
  boss: string | null;
  email: string;
  phone: string;
  username?: string;
  code: string;
  active: boolean;
  invited?: boolean;
  joined: string;
}

const OPS = say('Field service', 'الخدمة الميدانية');
const CARE = say('Customer support', 'خدمة العملاء');
const MONEY = say('Finance', 'الحسابات');
const HEAD = say('Management', 'الإدارة');

type Seed = [id: string, en: string, ar: string, titleEn: string, titleAr: string, dept: string, role: string, level: number, boss: string | null];
const SEEDS: Seed[] = [
  ['u1', 'Mona Adel', 'منى عادل', 'General manager', 'المدير العام', HEAD, 'owner', 0, null],
  ['u2', 'Omar Nabil', 'عمر نبيل', 'Service manager', 'مدير الخدمة', OPS, 'manager', 1, 'u1'],
  ['u3', 'Sara Hassan', 'سارة حسن', 'Support manager', 'مدير خدمة العملاء', CARE, 'manager', 1, 'u1'],
  ['u4', 'Youssef Karim', 'يوسف كريم', 'Finance manager', 'مدير الحسابات', MONEY, 'finance', 1, 'u1'],
  ['u5', 'Hana Samir', 'هنا سمير', 'Team lead', 'قائد فريق', OPS, 'lead', 2, 'u2'],
  ['u6', 'Tarek Fouad', 'طارق فؤاد', 'Team lead', 'قائد فريق', OPS, 'lead', 2, 'u2'],
  ['u7', 'Laila Magdy', 'ليلى مجدي', 'Team lead', 'قائد فريق', CARE, 'lead', 2, 'u3'],
  ['u8', 'Karim Ali', 'كريم علي', 'Technician', 'فني', OPS, 'member', 3, 'u5'],
  ['u9', 'Nour Sami', 'نور سامي', 'Technician', 'فني', OPS, 'member', 3, 'u5'],
  ['u10', 'Ahmed Reda', 'أحمد رضا', 'Technician', 'فني', OPS, 'member', 3, 'u5'],
  ['u11', 'Dina Wael', 'دينا وائل', 'Technician', 'فني', OPS, 'member', 3, 'u6'],
  ['u12', 'Ziad Hatem', 'زياد حاتم', 'Technician', 'فني', OPS, 'member', 3, 'u6'],
  ['u13', 'Salma Tarek', 'سلمى طارق', 'Support agent', 'موظف خدمة عملاء', CARE, 'member', 3, 'u7'],
  ['u14', 'Farah Nader', 'فرح نادر', 'Support agent', 'موظف خدمة عملاء', CARE, 'member', 3, 'u7'],
  ['u15', 'Hossam Amin', 'حسام أمين', 'Accountant', 'محاسب', MONEY, 'finance', 2, 'u4'],
  ['u16', 'Malak Essam', 'ملك عصام', 'Support agent', 'موظف خدمة عملاء', CARE, 'member', 3, 'u7'],
];

const people: Person[] = SEEDS.map(([id, en, ar, titleEn, titleAr, dept, role, level, boss], i) => {
  const user = en.toLowerCase().replace(' ', '.');
  return {
    id, name: say(en, ar), title: say(titleEn, titleAr), dept, role, level, boss, email: `${user}@example.com`, phone: `+20 10${10_203_040 + i * 111_111}`,
    code: String(1001 + i), active: id !== 'u12', joined: `202${1 + (i % 5)}-0${1 + (i % 9)}-15`,
    ...(id === 'u16' ? { invited: true } : { username: user }),
  };
});

const ME_KEY = 'app.me';
function savedMe(): string {
  try {
    const id = sessionStorage.getItem(ME_KEY);
    return people.some((p) => p.id === id) ? id! : 'u1';
  } catch {
    return 'u1';
  }
}

const store = createStore<{ people: Person[]; meId: string }>({ people, meId: savedMe() }, { name: 'directory', local: ['meId'] });

export const useDirectory = store.use;
export const onDirectory = store.subscribe;
export const getPeople = () => store.get().people;
export const personOf = (id: string | null | undefined) => store.get().people.find((p) => p.id === id);
export const nameOf = (id: string | null | undefined) => personOf(id)?.name ?? '—';
export const me = () => personOf(store.get().meId)!;

export function useMe(): Person {
  const { people: all, meId } = store.use();
  return all.find((p) => p.id === meId)!;
}

export function signInAs(id: string) {
  store.set({ meId: id });
  try {
    sessionStorage.setItem(ME_KEY, id);
  } catch {
    return;
  }
}

export const patchPerson = (id: string, change: Partial<Person>) => store.set((s) => ({ people: s.people.map((p) => (p.id === id ? { ...p, ...change } : p)) }));

export function addPerson(input: Pick<Person, 'name' | 'title' | 'dept' | 'role' | 'level' | 'boss' | 'email' | 'phone'>): Person {
  const code = String(Math.max(1000, ...getPeople().map((p) => Number(p.code) || 0)) + 1);
  const person: Person = { ...input, id: newId('u'), code, active: true, invited: true, joined: new Date().toISOString().slice(0, 10) };
  store.set((s) => ({ people: [...s.people, person] }));
  return person;
}
