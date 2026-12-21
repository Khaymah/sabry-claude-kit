import { useContext, useLayoutEffect } from 'react';
import { PageHeaderContext } from './page-header-context';

export function usePageDescription(text: string | null): void {
  const { setDescription } = useContext(PageHeaderContext);
  useLayoutEffect(() => {
    setDescription(text);
    return () => setDescription(null);
  }, [text, setDescription]);
}
