import { useTranslation } from 'react-i18next';
import Check from 'lucide-react/dist/esm/icons/check.mjs';
import { Field, FIELD_CLASS } from '@/components/page';
import { PasswordInput } from '@/components/shared';
import { cn } from '@/lib/utils';
import { passwordChecks } from './identity';

const LOOK = cn(FIELD_CLASS, 'pe-11 [&+button]:px-3.5');

export function PasswordField({ id, label, value, onChange, fresh, hint }: { id: string; label: string; value: string; onChange: (v: string) => void; fresh?: boolean; hint?: string }) {
  return <Field label={label} hint={hint}><span dir="ltr"><PasswordInput id={id} dir="ltr" autoComplete={fresh ? 'new-password' : 'current-password'} aria-invalid={hint ? true : undefined} className={LOOK} value={value} onChange={(e) => onChange(e.target.value)} /></span></Field>;
}

export function NewPassword({ label, value, again, onValue, onAgain }: { label?: string; value: string; again: string; onValue: (v: string) => void; onAgain: (v: string) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <PasswordField id="np-new" fresh label={label ?? t('access.password')} value={value} onChange={onValue} />
      <PasswordField id="np-again" fresh label={t('access.again')} value={again} onChange={onAgain} />
      <ul aria-label={t('access.conditions')} className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
        {passwordChecks(value, again).map((c) => (
          <li key={c.id} className={cn('flex items-center gap-1.5', c.ok ? 'text-success-text' : 'text-muted-foreground')}>
            <span aria-hidden className={cn('flex size-4 items-center justify-center rounded-full border', c.ok ? 'border-transparent bg-success-soft' : 'border-input')}>{c.ok ? <Check className="size-3" /> : null}</span>
            {t(`access.check.${c.id}`)}<span className="sr-only"> ({t(c.ok ? 'access.met' : 'access.notMet')})</span>
          </li>
        ))}
      </ul>
    </>
  );
}
