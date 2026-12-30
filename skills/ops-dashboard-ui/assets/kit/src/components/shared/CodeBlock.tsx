import { useTranslation } from 'react-i18next';
import Copy from 'lucide-react/dist/esm/icons/copy.mjs';
import { Button } from '@/components/ui/button';
import { copyText } from '@/lib/copy';

export function CodeBlock({ text, label, copied, onCopied }: { text: string; label: string; copied?: string; onCopied?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <pre dir="ltr" aria-label={label} tabIndex={0} className="m-0 max-h-[40dvh] overflow-auto rounded-xl border border-border bg-surface p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-foreground select-all">
        {text}
      </pre>
      <Button variant="outline" size="sm" className="self-start" onClick={() => copyText(text, copied, onCopied)}>
        <Copy aria-hidden />
        {t('common.copy')}
      </Button>
    </div>
  );
}
