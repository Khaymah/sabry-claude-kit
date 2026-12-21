import axios from 'axios';
import i18n from '@/i18n';

export function getErrorMessage(err: unknown, fallback?: string | null): string {
  if (axios.isAxiosError(err)) {
    if (!err.response && err.code !== 'ERR_CANCELED') {
      return i18n.t('common.serverUnavailable');
    }
    const code = (err.response?.data as { Code?: string } | undefined)?.Code;
    if (code && i18n.exists(`errors.codes.${code}`)) return i18n.t(`errors.codes.${code}`);
    return (
      (err.response?.data as { message?: string } | undefined)?.message ||
      err.message ||
      i18n.t('common.requestFailed')
    );
  }
  if (err instanceof Error) return err.message;
  return fallback || i18n.t('errors.generic');
}
