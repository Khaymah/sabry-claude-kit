import i18n from '@/i18n';
import { DEMO } from '@/lib/sample';
import { reportFailure, reportSuccess } from './connection';

const KEY = 'demo.connection';
let dropped = false;

function mode(): string {
  if (!DEMO) return '';
  try {
    const asked = new URLSearchParams(window.location.search).get('connection');
    if (asked && !dropped) sessionStorage.setItem(KEY, asked);
    return sessionStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

function failure(now: string): number | null | undefined {
  if (now.startsWith('offline')) return null;
  return now.startsWith('unreachable') ? 503 : undefined;
}

const failed = (status: number | null) => Object.assign(new Error(i18n.t('common.serverUnavailable')), { status });

export async function answer(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  const now = mode();
  const status = navigator.onLine ? failure(now) : null;
  if (status === undefined) return reportSuccess();
  if (navigator.onLine && now.endsWith('-later') && !dropped) {
    setTimeout(() => {
      dropped = true;
      reportFailure(status);
    });
    return;
  }
  reportFailure(status);
  throw failed(status);
}

export async function probeServer(): Promise<number> {
  const status = navigator.onLine ? failure(mode()) : null;
  if (status === null) throw failed(status);
  return status ?? 200;
}

export function startDemoConnection() {
  const now = mode();
  const status = failure(now);
  if (status !== undefined && !now.endsWith('-later')) reportFailure(status);
}
