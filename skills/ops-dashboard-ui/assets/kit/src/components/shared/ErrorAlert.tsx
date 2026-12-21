import RequestIdBadge from './RequestIdBadge';
import { getErrorMessage } from './error';

export interface ErrorAlertProps {
  error: unknown;
  requestId?: string | null;
  className?: string;
}

export function ErrorAlert({ error, requestId, className }: ErrorAlertProps) {
  return (
    <div
      className={[
        'rounded-lg border border-destructive/25 bg-danger-soft px-2 py-1.5 text-sm text-danger-text',
        className ?? '',
      ].join(' ')}
      role="alert"
    >
      <div>{getErrorMessage(error)}</div>
      <RequestIdBadge requestId={requestId} />
    </div>
  );
}

