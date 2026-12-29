import { useSyncExternalStore } from 'react';

const PHONE = window.matchMedia('(max-width: 767px)');

const subscribe = (change: () => void) => {
  PHONE.addEventListener('change', change);
  return () => PHONE.removeEventListener('change', change);
};

export const usePhone = () => useSyncExternalStore(subscribe, () => PHONE.matches);
