import type { FormEvent } from 'react';

export const submit = (fn: () => void) => (event: FormEvent) => {
  event.preventDefault();
  event.stopPropagation();
  fn();
};
