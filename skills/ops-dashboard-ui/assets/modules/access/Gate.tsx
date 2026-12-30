import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.mjs';
import { probeServer } from '@/app/mockServer';
import { nameOf, useDirectory, type Person } from '@/app/directory';
import { BRAND } from '@/app/brand';
import type { SignOutReason } from '@/app/session';
import { DetailRow, DetailRows } from '@/components/ops';
import { Field, FIELD_CLASS } from '@/components/page';
import { LanguageSwitcher } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { classify, isDown } from '@/lib/outcome';
import { DEMO } from '@/lib/sample';
import { submit } from '@/lib/submit';
import { cn } from '@/lib/utils';
import { NewPassword, PasswordField } from './NewPassword';
import { CodeField, DemoCode, EnrollSteps, SpareCodes } from './TwoStep';
import { findByIdentifier, identifierKind, passwordChecks, suggestUsername, usernameProblem } from './identity';
import { acceptInvite, addressNow, enter, networkBlocks, openGate, passSecond, passwordFits, secondStep, setOutside, setPassword, useSecurity, type GateView } from './store';

const CHIP = 'inline-flex h-9 shrink-0 items-center rounded-lg border border-input px-3 text-[13px] text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30';
const TRIES = 5;

function Frame({ title, hint, back, children, below }: { title: string; hint?: ReactNode; back?: boolean; children: ReactNode; below?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <main className="gate flex h-dvh flex-col items-center overflow-y-auto bg-background px-3 py-6 md:py-10">
      <div className="my-auto flex w-full max-w-[420px] flex-col gap-3">
        <div className="flex items-center justify-center gap-2.5 pb-1">
          {BRAND.logo ? <img src={BRAND.logo} alt="" className="size-10 rounded-xl object-contain" /> : <span aria-hidden className="flex size-10 items-center justify-center rounded-xl bg-primary text-lg font-semibold text-primary-foreground">{BRAND.monogram}</span>}
          <span className="text-lg font-semibold text-strong">{t(BRAND.titleKey)}</span>
        </div>
        <section className="flex flex-col gap-3 rounded-[20px] border border-border bg-card p-4 md:p-5">
          <header className="flex items-start gap-2">
            {back ? <Button type="button" variant="outline" size="sm" className="size-9 shrink-0 p-0" aria-label={t('access.toLogin')} title={t('access.toLogin')} onClick={() => openGate({ view: 'login' })}><ArrowRight className="ltr:rotate-180" aria-hidden /></Button> : null}
            <div className="min-w-0">
              <h1 className="m-0 text-xl font-semibold leading-snug text-strong">{title}</h1>
              {hint ? <p className="m-0 mt-0.5 text-[13px] text-muted-foreground">{hint}</p> : null}
            </div>
          </header>
          {children}
        </section>
        {DEMO ? below : null}
        <div className="flex justify-center"><LanguageSwitcher /></div>
      </div>
    </main>
  );
}

const Problem = ({ children }: { children: ReactNode }) => <p role="alert" className="m-0 rounded-xl bg-danger-soft px-3 py-2.5 text-sm text-danger-text">{children}</p>;

function Trial({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return <section aria-label={t('access.demoOnly')} className="flex flex-col gap-2 rounded-[20px] border border-dashed border-border p-3"><h2 className="m-0 text-[13px] font-medium text-muted-foreground">{t('access.demoOnly')}</h2>{children}</section>;
}

function Identifier({ id, value, onChange }: { id: string; value: string; onChange: (next: string) => void }) {
  const { t } = useTranslation();
  const kind = identifierKind(value);
  return (
    <Field label={t('access.identifier')}>
      <span dir="ltr" className="relative block">
        <input id={id} dir="ltr" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} className={cn(FIELD_CLASS, 'pe-28')} value={value} onChange={(e) => onChange(e.target.value)} />
        {kind ? <span className="pointer-events-none absolute inset-y-0 end-2.5 my-auto flex h-6 items-center rounded-md bg-card px-1.5 text-xs text-muted-foreground">{t(`access.kind.${kind}`)}</span> : null}
      </span>
    </Field>
  );
}

function useEnter() {
  const { t } = useTranslation();
  return (user: Person) => {
    enter(user);
    toast.success(t('access.welcome', { name: user.name }));
  };
}

function Login({ start, reason }: { start?: string; reason?: SignOutReason }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const { outside } = useSecurity();
  const welcome = useEnter();
  const [identifier, setIdentifier] = useState(start ?? '');
  const [password, setPasswordText] = useState('');
  const [problem, setProblem] = useState('');
  const sample = people.find((p) => p.id === 'u8') ?? people[0]!;
  const invited = people.find((p) => p.invited);
  const starters = people.filter((p, i) => p.active && !p.invited && people.findIndex((x) => x.role === p.role && x.active && !x.invited) === i);
  const send = async () => {
    const status = await probeServer().catch(() => null);
    if (isDown(classify(status, navigator.onLine))) return setProblem(t('access.wrong.server'));
    const user = findByIdentifier(people.filter((p) => !p.invited), identifier);
    if (!user || !passwordFits(user.id, password)) return setProblem(t('access.wrong.login'));
    if (!user.active) return setProblem(t('access.wrong.stopped'));
    if (networkBlocks(user)) return setProblem(t('access.wrong.network', { ip: addressNow() }));
    const next = secondStep(user);
    if (next) return openGate({ view: next, user: user.id });
    welcome(user);
  };
  return (
    <Frame
      title={t('access.login')}
      hint={t('access.loginHint')}
      below={(
        <Trial>
          <span className="text-xs text-muted-foreground">{t('access.demoWays', { name: sample.name })}</span>
          <div className="flex flex-wrap gap-1.5">{([['code', sample.code], ['phone', sample.phone], ['email', sample.email], ['username', sample.username]] as const).map(([kind, value]) => <button key={kind} type="button" className={CHIP} onClick={() => { setIdentifier(value ?? ''); setPasswordText('sample-1'); setProblem(''); }}>{t(`access.kind.${kind}`)}</button>)}</div>
          <span className="text-xs text-muted-foreground">{t('access.demoAs')}</span>
          <div className="flex flex-wrap gap-1.5">{starters.map((p) => <button key={p.id} type="button" className={CHIP} onClick={() => welcome(p)}>{p.title}</button>)}</div>
          <label htmlFor="gate-out" className="flex min-h-10 cursor-pointer items-center justify-between gap-2 text-[13px]"><span>{t('access.demoOutside')} <bdi dir="ltr" className="text-muted-foreground">{addressNow()}</bdi></span><Switch id="gate-out" checked={outside} onCheckedChange={(on) => { setOutside(on); setProblem(''); }} /></label>
          {invited ? <Button type="button" variant="outline" className="w-full" onClick={() => openGate({ view: 'invite', user: invited.id })}>{t('access.demoInvite', { name: invited.name })}</Button> : null}
        </Trial>
      )}
    >
      {reason ? <p role="status" className={cn('m-0 rounded-xl px-3 py-2.5 text-sm', reason === 'signedOut' ? 'bg-muted text-muted-foreground' : 'bg-warning-soft text-warning-text')}>{t(`access.signedOut.${reason}`)}</p> : null}
      <form onSubmit={submit(() => void send())} className="flex flex-col gap-3">
        <Identifier id="gate-id" value={identifier} onChange={(v) => { setIdentifier(v); setProblem(''); }} />
        <PasswordField id="gate-pass" label={t('access.password')} value={password} onChange={(v) => { setPasswordText(v); setProblem(''); }} />
        {problem ? <Problem>{problem}</Problem> : null}
        <Button type="submit" className="h-11 w-full" disabled={!identifier.trim() || !password}>{t('access.enter')}</Button>
        <Button type="button" variant="ghost" className="h-10 w-full text-primary-text" onClick={() => openGate({ view: 'forgot', start: identifier })}>{t('access.forgot')}</Button>
      </form>
    </Frame>
  );
}

function Code({ user }: { user: Person }) {
  const { t } = useTranslation();
  const { twoStep } = useSecurity();
  const welcome = useEnter();
  const [spare, setSpare] = useState(false);
  const [code, setCode] = useState('');
  const [tries, setTries] = useState(0);
  const send = () => {
    if (passSecond(user.id, code)) return welcome(user);
    if (tries + 1 >= TRIES) {
      toast.error(t('access.wrong.tries', { n: TRIES }));
      return openGate({ view: 'login' });
    }
    setTries(tries + 1);
    setCode('');
  };
  const problem = tries ? t(spare ? 'access.wrong.spare' : 'access.wrong.code') : undefined;
  return (
    <Frame title={t('access.second')} hint={t(spare ? 'access.secondSpare' : 'access.secondApp')} back>
      <form onSubmit={submit(send)} className="flex flex-col gap-3">
        {spare
          ? <Field label={t('access.spareCode')} hint={problem}><input id="gate-spare" dir="ltr" autoCapitalize="none" autoComplete="off" spellCheck={false} aria-invalid={problem ? true : undefined} className={FIELD_CLASS} value={code} onChange={(e) => setCode(e.target.value)} placeholder="xxxx-xxxx" /></Field>
          : <CodeField id="gate-code" value={code} problem={problem} onChange={setCode} />}
        <Button type="submit" className="h-11 w-full" disabled={spare ? code.trim().length < 9 : code.length !== 6}>{t('access.enter')}</Button>
        <Button type="button" variant="ghost" className="h-10 w-full text-primary-text" onClick={() => { setSpare(!spare); setCode(''); setTries(0); }}>{t(spare ? 'access.haveApp' : 'access.noPhone')}</Button>
        {spare ? null : <DemoCode secret={twoStep[user.id]!.secret} />}
      </form>
    </Frame>
  );
}

function Enroll({ user }: { user: Person }) {
  const { t } = useTranslation();
  const welcome = useEnter();
  const [codes, setCodes] = useState<string[] | null>(null);
  return (
    <Frame title={t(codes ? 'access.spareCodes' : 'access.turnOn')} hint={codes ? undefined : t('access.forced')} back={!codes}>
      {codes ? <><SpareCodes codes={codes} /><Button type="button" className="h-11 w-full" onClick={() => welcome(user)}>{t('access.keptEnter')}</Button></> : <EnrollSteps user={user} onDone={setCodes} />}
    </Frame>
  );
}

function Forgot({ start }: { start?: string }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const [identifier, setIdentifier] = useState(start ?? '');
  const [sent, setSent] = useState(false);
  const user = findByIdentifier(people.filter((p) => p.active && !p.invited), identifier);
  if (sent) {
    return (
      <Frame title={t('access.checkMail')} hint={t('access.checkMailHint')} back below={user ? <Trial><Button type="button" variant="outline" className="w-full" onClick={() => openGate({ view: 'reset', user: user.id })}>{t('access.demoLink')}</Button></Trial> : null}>
        <p className="m-0 text-sm text-muted-foreground">{t('access.linkLife')}</p>
        <Button type="button" variant="outline" className="h-11 w-full" onClick={() => setSent(false)}>{t('access.sendAgain')}</Button>
      </Frame>
    );
  }
  return (
    <Frame title={t('access.forgotTitle')} hint={t('access.forgotHint')} back>
      <form onSubmit={submit(() => setSent(true))} className="flex flex-col gap-3">
        <Identifier id="gate-forgot" value={identifier} onChange={setIdentifier} />
        <Button type="submit" className="h-11 w-full" disabled={!identifier.trim()}>{t('access.sendLink')}</Button>
      </form>
    </Frame>
  );
}

function Reset({ user }: { user: Person }) {
  const { t } = useTranslation();
  const [value, setValue] = useState('');
  const [again, setAgain] = useState('');
  const save = () => {
    setPassword(user.id, value);
    toast.success(t('access.passwordSaved'));
    openGate({ view: 'login', start: user.username ?? user.email });
  };
  return (
    <Frame title={t('access.newPassword')} hint={user.name} back>
      <form onSubmit={submit(save)} className="flex flex-col gap-3">
        <input type="text" autoComplete="username" className="hidden" readOnly value={user.username ?? user.email} />
        <NewPassword value={value} again={again} onValue={setValue} onAgain={setAgain} />
        <Button type="submit" className="h-11 w-full" disabled={passwordChecks(value, again).some((c) => !c.ok)}>{t('common.save')}</Button>
      </form>
    </Frame>
  );
}

function Invite({ user }: { user: Person }) {
  const { t } = useTranslation();
  const { people } = useDirectory();
  const welcome = useEnter();
  const [username, setUsername] = useState(() => user.username ?? suggestUsername(people, user.email, user.id));
  const [value, setValue] = useState('');
  const [again, setAgain] = useState('');
  const [blocked, setBlocked] = useState('');
  if (!user.invited) {
    return (
      <Frame title={t('access.inviteDead')} hint={t('access.inviteDeadHint')}>
        <Button type="button" className="h-11 w-full" onClick={() => openGate({ view: 'login' })}>{t('access.login')}</Button>
      </Frame>
    );
  }
  const problem = usernameProblem(people, username, user.id);
  const save = () => {
    if (networkBlocks(user)) return setBlocked(t('access.wrong.network', { ip: addressNow() }));
    setPassword(user.id, value);
    acceptInvite(user.id, username.trim().toLowerCase());
    if (secondStep(user)) return openGate({ view: 'enroll', user: user.id });
    welcome(user);
  };
  return (
    <Frame title={t('access.welcome', { name: user.name })} hint={t('access.inviteHint')}>
      <div className="rounded-xl bg-muted px-3 py-1">
        <DetailRows>
          <DetailRow label={t('people.code')}><bdi className="tabular-nums">{user.code}</bdi></DetailRow>
          <DetailRow label={t('people.title')}>{user.title} · {user.dept}</DetailRow>
          <DetailRow label={t('people.boss')}>{nameOf(user.boss)}</DetailRow>
          <DetailRow label={t('people.email')}><bdi dir="ltr" className="break-all">{user.email}</bdi></DetailRow>
        </DetailRows>
      </div>
      <p className="m-0 text-[13px] text-muted-foreground">{t('access.inviteWrong')}</p>
      <form onSubmit={submit(save)} className="flex flex-col gap-3">
        <Field label={t('access.kind.username')} hint={username && problem ? t(`access.wrong.username.${problem}`) : undefined}><input id="gate-username" dir="ltr" autoComplete="username" autoCapitalize="none" spellCheck={false} aria-invalid={username && problem ? true : undefined} className={FIELD_CLASS} value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
        <NewPassword value={value} again={again} onValue={setValue} onAgain={setAgain} />
        {blocked ? <Problem>{blocked}</Problem> : null}
        <Button type="submit" className="h-11 w-full" disabled={Boolean(problem) || passwordChecks(value, again).some((c) => !c.ok)}>{t('access.activate')}</Button>
      </form>
    </Frame>
  );
}

export default function Gate({ gate }: { gate: GateView }) {
  const { people } = useDirectory();
  const { twoStep } = useSecurity();
  const user = 'user' in gate ? people.find((p) => p.id === gate.user) : undefined;
  if (gate.view === 'invite' && user) return <Invite key={user.id} user={user} />;
  if (gate.view === 'reset' && user) return <Reset key={user.id} user={user} />;
  if (gate.view === 'code' && user && twoStep[user.id]) return <Code key={user.id} user={user} />;
  if (gate.view === 'enroll' && user) return <Enroll key={user.id} user={user} />;
  if (gate.view === 'forgot') return <Forgot start={gate.start} />;
  return gate.view === 'login' ? <Login start={gate.start} reason={gate.reason} /> : <Login />;
}
