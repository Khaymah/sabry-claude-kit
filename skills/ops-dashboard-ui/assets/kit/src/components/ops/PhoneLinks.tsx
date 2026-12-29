import MessageCircle from 'lucide-react/dist/esm/icons/message-circle.mjs';
import Phone from 'lucide-react/dist/esm/icons/phone.mjs';
import { useTranslation } from 'react-i18next';

export function PhoneLinks({ phone }: { phone: string | null | undefined }) {
  const { t } = useTranslation();
  const raw = (phone ?? '').trim();
  if (!raw) return <span className="text-muted-foreground">—</span>;
  const digits = raw.replace(/[^\d]/g, '');
  const icon = 'flex size-6 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground transition-colors hover:bg-accent hover:text-primary-text';
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap" data-prevent-row-click>
      <bdi dir="ltr" data-phone-number className="tabular-nums">{raw}</bdi>
      <a href={`tel:+${digits}`} className={icon} aria-label={t('ops.call')} title={t('ops.call')}>
        <Phone className="size-3.5" aria-hidden />
      </a>
      <a href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer noopener" className={icon} aria-label={t('ops.whatsapp')} title={t('ops.whatsapp')}>
        <MessageCircle className="size-3.5" aria-hidden />
      </a>
    </span>
  );
}
