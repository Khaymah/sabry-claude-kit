import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import qrcode from 'qrcode-generator';
import { toast } from 'sonner';
import type { Person } from '@/app/directory';
import { Field, FIELD_CLASS } from '@/components/page';
import { Button } from '@/components/ui/button';
import { DEMO } from '@/lib/sample';
import { submit } from '@/lib/submit';
import { useNow } from '@/lib/useNow';
import { cn } from '@/lib/utils';
import { enableTwoStep, newCodes, newSecret } from './store';
import { codeNow, matchStep, otpLink } from './totp';

const digits = (v: string) => v.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[^0-9]/g, '');

export function CodeField({ id, value, onChange, problem }: { id: string; value: string; onChange: (v: string) => void; problem?: string }) {
  const { t } = useTranslation();
  return <Field label={t('access.appCode')} hint={problem}><input id={id} dir="ltr" inputMode="numeric" autoComplete="one-time-code" maxLength={6} aria-invalid={problem ? true : undefined} className={cn(FIELD_CLASS, 'text-center text-lg tracking-[0.4em]')} value={value} onChange={(e) => onChange(digits(e.target.value))} /></Field>;
}

export function DemoCode({ secret }: { secret: string }) {
  const { t } = useTranslation();
  const now = useNow();
  if (!DEMO) return null;
  return <p className="m-0 flex items-center justify-between gap-2 rounded-xl border border-dashed border-border px-3 py-2 text-[13px] text-muted-foreground"><span>{t('access.demoCode')}</span><bdi dir="ltr" data-code className="text-base font-semibold tabular-nums text-strong">{codeNow(secret, now)}</bdi></p>;
}

function Qr({ text, label }: { text: string; label: string }) {
  const path = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const size = qr.getModuleCount();
    const cells = Array.from({ length: size * size }, (_, i) => i).filter((i) => qr.isDark(Math.floor(i / size), i % size));
    return { size, d: cells.map((i) => `M${(i % size) + 4} ${Math.floor(i / size) + 4}h1v1h-1z`).join('') };
  }, [text]);
  const box = path.size + 8;
  return <svg role="img" aria-label={label} viewBox={`0 0 ${box} ${box}`} className="mx-auto size-44 rounded-xl" shapeRendering="crispEdges"><rect width={box} height={box} fill="white" /><path d={path.d} fill="black" /></svg>;
}

export function SpareCodes({ codes }: { codes: string[] }) {
  const { t } = useTranslation();
  const copy = () => {
    if (!navigator.clipboard) return void toast.error(t('access.copyBlocked'));
    void navigator.clipboard.writeText(codes.join('\n')).then(() => toast.success(t('access.copied')), () => toast.error(t('access.copyBlocked')));
  };
  return (
    <>
      <p role="status" className="m-0 rounded-xl bg-warning-soft px-3 py-2.5 text-sm text-warning-text">{t('access.spareHint')}</p>
      <ul dir="ltr" data-codes className="m-0 grid list-none grid-cols-2 gap-1.5 p-0 text-center text-sm">{codes.map((c) => <li key={c} className="rounded-lg bg-muted py-2 font-medium tabular-nums tracking-wider text-strong">{c}</li>)}</ul>
      <Button type="button" variant="outline" className="h-10" onClick={copy}>{t('access.copyCodes')}</Button>
    </>
  );
}

export function EnrollSteps({ user, onDone }: { user: Person; onDone: (codes: string[]) => void }) {
  const { t } = useTranslation();
  const [secret] = useState(newSecret);
  const [code, setCode] = useState('');
  const [wrong, setWrong] = useState(false);
  const confirm = () => {
    const step = matchStep(secret, code, 0);
    if (step === null) return setWrong(true);
    const codes = newCodes();
    enableTwoStep(user.id, { secret, codes, step });
    onDone(codes);
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={submit(confirm)}>
      <p className="m-0 text-sm text-muted-foreground">{t('access.scan')}</p>
      <Qr label={t('access.qr')} text={otpLink(secret, t('app.brandTitle'), user.username ?? user.email)} />
      <div className="flex flex-col gap-0.75"><span className="text-[13px] font-medium text-muted-foreground">{t('access.byHand')}</span><code dir="ltr" className="select-all rounded-xl border border-input bg-muted px-3 py-2 text-center text-sm leading-relaxed text-strong">{secret.match(/.{1,4}/g)!.join(' ')}</code></div>
      <p className="m-0 text-sm text-muted-foreground">{t('access.typeSix')}</p>
      <CodeField id="ts-code" value={code} problem={wrong ? t('access.wrong.code') : undefined} onChange={(v) => { setCode(v); setWrong(false); }} />
      <DemoCode secret={secret} />
      <Button type="submit" className="h-11 w-full" disabled={code.length !== 6}>{t('access.confirm')}</Button>
    </form>
  );
}
