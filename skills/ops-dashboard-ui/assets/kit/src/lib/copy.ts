import { toast } from 'sonner';
import i18n from '@/i18n';

export function copyText(text: string, done?: string, onDone?: () => void) {
  void Promise.resolve()
    .then(() => navigator.clipboard.writeText(text))
    .then(
      () => {
        onDone?.();
        toast.success(done ?? i18n.t('common.copied'));
      },
      () => toast.error(i18n.t('common.copyFailed')),
    );
}
