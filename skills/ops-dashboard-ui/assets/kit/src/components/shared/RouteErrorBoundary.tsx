import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChunkFallback } from '@/app/ChunkFallback';
import { Button } from '@/components/ui/button';

const STALE_CHUNK = /dynamically imported module|Importing a module script failed|Loading chunk|Unable to preload/i;

function RouteErrorFallback({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex min-h-[40dvh] flex-col items-center justify-center gap-2 text-center">
      <p className="text-base font-medium text-text">{t('common.pageError')}</p>
      <Button type="button" variant="outline" onClick={onRetry}>
        {t('common.tryAgain')}
      </Button>
    </div>
  );
}

type Props = { children: ReactNode; area?: 'page' | 'part'; fallback?: ReactNode; onError?: () => void };
type State = { failed: boolean; stale: boolean };

export class RouteErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, stale: false };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, stale: error instanceof Error && STALE_CHUNK.test(error.message) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[RouteErrorBoundary]', error, info.componentStack);
    this.props.onError?.();
  }

  reset = () => this.setState({ failed: false, stale: false });

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    if (this.state.stale) return <ChunkFallback area={this.props.area} onRetry={this.reset} stale={<RouteErrorFallback onRetry={() => window.location.reload()} />} />;
    return <RouteErrorFallback onRetry={this.reset} />;
  }
}
