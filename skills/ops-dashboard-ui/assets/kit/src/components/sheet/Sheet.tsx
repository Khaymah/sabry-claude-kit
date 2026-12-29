import { useContext, useEffect, useId, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import X from 'lucide-react/dist/esm/icons/x.mjs';
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.mjs';
import { cn } from '@/lib/utils';
import { RouteErrorBoundary } from '@/components/shared/RouteErrorBoundary';
import { SheetStackContext, sheetPanelId } from './sheet-context';

const MAX_DEPTH = 3;

const SIZES = {
  sm: 'sm:w-[min(440px,calc(100vw-0.75rem))]',
  md: 'sm:w-[min(560px,calc(100vw-0.75rem))]',
  lg: 'sm:w-[min(760px,calc(100vw-0.75rem))]',
  xl: 'sm:w-[min(960px,calc(100vw-0.75rem))]',
  full: 'sm:w-[calc(100vw-0.75rem)]',
} as const;

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof SIZES;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  dismissible?: boolean;
  headerExtra?: ReactNode;
  leading?: ReactNode;
  headerContent?: ReactNode;
  tabs?: ReactNode;
  bodyClassName?: string;
  fixedHeight?: boolean;
  trail?: ReactNode;
  children: ReactNode;
}

export function Sheet({
  open,
  onClose,
  title,
  description,
  footer,
  size = 'md',
  onSubmit,
  dismissible = true,
  headerExtra,
  leading,
  headerContent,
  tabs,
  bodyClassName,
  fixedHeight = false,
  trail,
  children,
}: SheetProps) {
  const { t, i18n } = useTranslation();
  const ctx = useContext(SheetStackContext);
  const id = useId();
  const register = ctx?.register;
  const openId = ctx?.open;
  const closeId = ctx?.close;
  const remove = ctx?.remove;

  useEffect(() => {
    register?.(id, { onClose, dismissible });
  });

  useEffect(() => {
    if (open) openId?.(id);
    else closeId?.(id);
  }, [open, id, openId, closeId]);

  useEffect(() => {
    return () => remove?.(id);
  }, [id, remove]);

  if (!ctx?.host) return null;
  const index = ctx.entries.findIndex((entry) => entry.id === id);
  if (index < 0) return null;

  const entry = ctx.entries[index]!;
  const liveAfter = ctx.entries.filter((other, position) => position > index && other.phase !== 'leave').length;
  const depth = entry.phase === 'leave' ? 0 : liveAfter;
  const isTop = entry.phase !== 'leave' && liveAfter === 0;
  const titleId = `${sheetPanelId(id)}-title`;
  const isNested = index > 0;
  const isRtl = i18n.dir() === 'rtl';

  const content = (
    <>
        <header data-wrap className="flex shrink-0 flex-wrap items-start gap-x-1.5 border-b border-border px-3 py-2.5">
          {leading}
          <div className="min-w-0 flex-1 text-start">
            {trail}
            <h2 id={titleId} title={typeof title === 'string' ? title : undefined} className="break-words text-[18px] font-semibold leading-snug text-strong">
              {title}
            </h2>
            {description || fixedHeight ? <p className="mt-1 min-h-[21px] text-[13px] leading-relaxed text-muted-foreground">{description}</p> : null}
          </div>
          {headerExtra}
          <button
            type="button"
            onClick={() => dismissible && onClose()}
            disabled={!dismissible}
            aria-label={isNested ? t('common.back') : t('common.close')}
            className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-input text-muted-foreground transition-colors hover:bg-accent hover:text-strong disabled:opacity-50"
          >
            {isNested ? <ArrowRight className="size-[18px] rtl:rotate-0 ltr:rotate-180" aria-hidden /> : <X className="size-[18px]" aria-hidden />}
          </button>
          {headerContent ? <div className="min-w-0 basis-full">{headerContent}</div> : null}
        </header>
        {tabs ? <div className="shrink-0 px-3 pt-1">{tabs}</div> : null}
        <div
          data-popover-bounds
          className={cn('scroll-mobile fill-scope flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3 py-2.5 [scrollbar-gutter:stable]', bodyClassName)}
        >
          <RouteErrorBoundary>{children}</RouteErrorBoundary>
        </div>
        {footer ? (
          <footer data-wrap className="flex shrink-0 flex-wrap items-center justify-end gap-1 border-t border-border bg-card px-3 py-2">
            {footer}
          </footer>
        ) : null}
    </>
  );

  return createPortal(
    <section
      id={sheetPanelId(id)}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      inert={!isTop}
      data-phase={entry.phase === 'in' ? 'in' : 'out'}
      dir={isRtl ? 'rtl' : 'ltr'}
      style={{ '--depth': Math.min(depth, MAX_DEPTH), '--dir': isRtl ? -1 : 1, zIndex: index + 1 } as React.CSSProperties}
      className={cn(
        'sheet-panel absolute inset-x-0 bottom-0 flex max-h-[92dvh] flex-col overflow-hidden rounded-t-[22px] border-t border-input bg-card text-start text-foreground shadow-float outline-none',
        'sm:inset-y-1.5 sm:end-1.5 sm:start-auto sm:bottom-1.5 sm:max-h-none sm:rounded-[20px] sm:border',
        SIZES[size],
        fixedHeight && 'max-sm:h-[92dvh]',
      )}
    >
      {onSubmit ? (
        <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          {content}
        </form>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">{content}</div>
      )}
    </section>,
    ctx.host,
  );
}
