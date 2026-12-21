import { useState, type InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import Eye from 'lucide-react/dist/esm/icons/eye.mjs';
import EyeOff from 'lucide-react/dist/esm/icons/eye-off.mjs';
import { cn } from '@/lib/utils';

export interface PasswordInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  wrapperClassName?: string;
}

export function PasswordInput({
  className,
  wrapperClassName,
  id,
  ...props
}: PasswordInputProps) {
  const { t } = useTranslation();
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className={cn('relative', wrapperClassName)}>
      <input
        {...props}
        id={id}
        type={showPassword ? 'text' : 'password'}
        className={cn('pe-5', className)}
      />
      <button
        type="button"
        onClick={() => setShowPassword((v) => !v)}
        aria-label={showPassword ? t('login.hidePassword') : t('login.showPassword')}
        aria-pressed={showPassword}
        aria-controls={id}
        className="absolute inset-y-0 end-0 flex items-center px-1.5 text-textMuted hover:text-text focus:outline-none"
        tabIndex={-1}
      >
        {showPassword ? (
          <EyeOff className="size-4" aria-hidden />
        ) : (
          <Eye className="size-4" aria-hidden />
        )}
      </button>
    </div>
  );
}
