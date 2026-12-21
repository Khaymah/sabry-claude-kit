import { useState } from 'react';
import { useTranslation } from 'react-i18next';

interface RequestIdBadgeProps {
  requestId: string | null | undefined;
}

export default function RequestIdBadge({ requestId }: RequestIdBadgeProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  if (!requestId) return null;

  function handleCopy() {
    void navigator.clipboard.writeText(requestId!).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="mt-1 inline-flex items-center gap-0.75 rounded px-1 py-1 text-xs font-mono bg-background border border-border text-textMuted hover:text-text transition-colors"
      title={t('requestId.copy')}
    >
      <span className="text-textMuted/60">{t('requestId.label')}</span>
      <span dir="ltr" className="truncate max-w-[180px]">{requestId}</span>
      <span className="ms-1 text-xs opacity-60" aria-hidden>{copied ? '✓' : '⧉'}</span>
    </button>
  );
}
