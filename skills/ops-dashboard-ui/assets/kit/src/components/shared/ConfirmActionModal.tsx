import { useCallback, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useLayerEscape } from '@/components/sheet';
import LoaderCircle from 'lucide-react/dist/esm/icons/loader-circle.mjs';

export interface ConfirmActionModalProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
  isPending?: boolean;
  confirmDisabled?: boolean;
  destructive?: boolean;
}

export function ConfirmActionModal({
  open,
  title,
  description,
  children,
  confirmText,
  cancelText,
  onConfirm,
  onClose,
  isPending = false,
  confirmDisabled = false,
  destructive = false,
}: ConfirmActionModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  const handleClose = useCallback(() => {
    if (isPending) return;
    onClose();
  }, [onClose, isPending]);

  useLayerEscape(open, handleClose, panelRef);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[400] outline-none flex items-center justify-center bg-scrim p-2 backdrop-blur-[2px]"
      ref={panelRef}
      tabIndex={-1}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={handleClose}
    >
      <div
        className="max-h-[90dvh] w-full max-w-[400px] overflow-y-auto rounded-[20px] border border-input bg-card p-3 text-start shadow-float"
        onClick={(ev) => ev.stopPropagation()}
      >
        <h2 id={titleId} className="mb-1 text-[17px] font-semibold text-strong">
          {title}
        </h2>
        {description ? <p className="mb-2 text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
        {children ? <div className="mb-2.5">{children}</div> : null}
        <div className="h-2" />
        <div className="flex gap-1.5">
          <Button type="button" variant="outline" onClick={handleClose} disabled={isPending} className="flex-1">
            {cancelText || t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={isPending || confirmDisabled}
            onClick={onConfirm}
            className="flex-1"
          >
            {isPending ? <LoaderCircle className="size-4 animate-spin" /> : confirmText || t('common.submit')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
