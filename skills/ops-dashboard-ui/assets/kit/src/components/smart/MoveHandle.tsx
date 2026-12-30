import { useTranslation } from 'react-i18next';
import GripVertical from 'lucide-react/dist/esm/icons/grip-vertical.mjs';
import { cn } from '@/lib/utils';

export interface MoveHandleProps {
  name: string;
  reason?: string;
  describedBy?: string;
  onStep: (step: -1 | 1) => void;
}

export function MoveHandle({ name, reason, describedBy, onStep }: MoveHandleProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-move-handle
      data-no-tip={reason ? undefined : true}
      data-tip={reason}
      aria-label={t('smart.move', { label: name })}
      aria-disabled={reason ? true : undefined}
      aria-describedby={reason ? describedBy : undefined}
      className={cn('flex size-8 touch-none items-center justify-center rounded-lg text-muted-foreground', reason ? 'cursor-not-allowed opacity-60 pointer-coarse:invisible' : 'cursor-grab hover:text-strong active:cursor-grabbing')}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        if (!reason) onStep(event.key === 'ArrowUp' ? -1 : 1);
      }}
    >
      <GripVertical className="size-4" aria-hidden />
    </button>
  );
}
