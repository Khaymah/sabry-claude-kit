import { useTranslation } from 'react-i18next';
import Upload from 'lucide-react/dist/esm/icons/upload.mjs';
import { cn } from '@/lib/utils';
import { FIELD_CLASS } from './field-classes';

export function FilePick({ id, accept, name, onPick }: { id: string; accept: string; name?: string; onPick: (file: File | undefined) => void }) {
  const { t } = useTranslation();
  return (
    <span className={cn(FIELD_CLASS, 'relative flex cursor-pointer items-center gap-1.5 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30')}>
      <Upload aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className={cn('min-w-0 flex-1 truncate', !name && 'text-muted-foreground')} title={name}>{name ? <bdi>{name}</bdi> : t('files.choose')}</span>
      <input id={id} type="file" accept={accept} className="absolute inset-0 cursor-pointer opacity-0" onChange={(e) => { onPick(e.target.files?.[0]); e.target.value = ''; }} />
    </span>
  );
}
