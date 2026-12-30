import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

export const UNDO_MS = 10_000;

export interface UndoMessage {
  name: string;
  text: string;
  tone?: 'success' | 'warning' | 'error';
  undo?: () => void;
  waiting?: boolean;
}

export function useUndoToasts() {
  const { t } = useTranslation();
  const owner = useId();
  const open = useRef(new Set<string>());
  const gone = useRef(false);
  const due = useRef<Array<() => void>>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    gone.current = false;
    const ids = open.current;
    const waiting = due.current;
    return () => {
      gone.current = true;
      ids.forEach((id) => toast.dismiss(id));
      waiting.splice(0).forEach((run) => run());
    };
  }, []);
  useEffect(() => {
    due.current.splice(0).forEach((run) => run());
  }, [tick]);

  const afterRender = useCallback((run: () => void) => {
    if (gone.current) return run();
    due.current.push(run);
    setTick((n) => n + 1);
  }, []);

  const show = ({ name, text, tone = 'success', undo, waiting = false }: UndoMessage) => {
    if (gone.current && tone === 'success') return;
    const id = `${owner}${name}`;
    const offered = undo && !gone.current;
    if (offered) open.current.add(id);
    toast[tone](text, {
      id,
      duration: offered ? (waiting ? Infinity : UNDO_MS) : undefined,
      action: offered ? <button type="button" data-button data-action disabled={waiting} onClick={undo} className="disabled:opacity-50">{t('common.undo')}</button> : undefined,
    });
  };
  const close = (name: string) => toast.dismiss(`${owner}${name}`);

  return { show, close, afterRender };
}
