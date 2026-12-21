import { useEffect } from 'react';

const ROW = 'tr,li,[role=row]';
const INNER = 'button:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';

interface Snapshot {
  control: HTMLElement;
  row: HTMLElement | null;
  parent: HTMLElement | null;
  index: number;
  panel: HTMLElement | null;
}

function snapshotOf(control: HTMLElement): Snapshot {
  const row = control.closest<HTMLElement>(ROW);
  const parent = row?.parentElement ?? null;
  return {
    control,
    row,
    parent,
    index: row && parent ? Array.prototype.indexOf.call(parent.children, row) : -1,
    panel: control.closest<HTMLElement>('[role=dialog]'),
  };
}

function isLost(control: HTMLElement): boolean {
  return !control.isConnected || (control as HTMLButtonElement).disabled === true;
}

// IMPORTANT: an action can remove or disable the control that was focused (accept, shortlist, set status). Focus then goes to the next control of the same row, else the row, else the open sheet, else the page body region, never to <body>.
function recover(from: Snapshot): void {
  const row = from.row?.isConnected ? from.row : from.parent?.isConnected && from.index >= 0 ? (from.parent.children[from.index] as HTMLElement | undefined) : undefined;
  const next = row?.querySelector<HTMLElement>(INNER);
  if (next) next.focus({ preventScroll: true });
  else if (row && row.tabIndex >= 0) row.focus({ preventScroll: true });
  else if (from.panel?.isConnected) from.panel.focus({ preventScroll: true });
  else document.querySelector<HTMLElement>('[data-focus-fallback]')?.focus({ preventScroll: true });
}

export function useFocusRescue(): void {
  useEffect(() => {
    let last: Snapshot | null = null;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      last = target instanceof HTMLElement && target !== document.body ? snapshotOf(target) : null;
    };
    const observer = new MutationObserver(() => {
      if (!last || !isLost(last.control)) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== last.control) {
        last = null;
        return;
      }
      const lost = last;
      last = null;
      recover(lost);
    });
    document.addEventListener('focusin', onFocusIn);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      observer.disconnect();
    };
  }, []);
}
