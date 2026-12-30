export type Down = 'offline' | 'unreachable';
export type Outcome = 'ok' | 'signedOut' | 'error' | Down;

export function classify(status: number | null, online: boolean): Outcome {
  if (status === 401) return 'signedOut';
  if (status !== null && status < 400) return 'ok';
  if (status === null || !online) return 'offline';
  return status === 408 || status >= 500 ? 'unreachable' : 'error';
}

export const isDown = (outcome: Outcome): outcome is Down => outcome === 'offline' || outcome === 'unreachable';
