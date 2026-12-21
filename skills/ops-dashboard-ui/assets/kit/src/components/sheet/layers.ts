const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// IMPORTANT: every sheet stack and every compact dialog is a layer. Only the top layer answers Escape and Tab, and the page stays locked while any layer is open.
const OPEN_LAYERS: object[] = [];
let pageStyle = { overflow: '', overscroll: '' };

export interface Layer {
  isTop: () => boolean;
  release: () => void;
}

export function openLayer(): Layer {
  const token = {};
  if (OPEN_LAYERS.length === 0) {
    const root = document.documentElement.style;
    pageStyle = { overflow: root.overflow, overscroll: root.overscrollBehavior };
    root.overflow = 'hidden';
    root.overscrollBehavior = 'none';
  }
  OPEN_LAYERS.push(token);
  return {
    isTop: () => OPEN_LAYERS[OPEN_LAYERS.length - 1] === token,
    release: () => {
      const index = OPEN_LAYERS.indexOf(token);
      if (index >= 0) OPEN_LAYERS.splice(index, 1);
      if (OPEN_LAYERS.length !== 0) return;
      document.documentElement.style.overflow = pageStyle.overflow;
      document.documentElement.style.overscrollBehavior = pageStyle.overscroll;
    },
  };
}

export function keepTabInside(event: KeyboardEvent, root: HTMLElement): void {
  const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (item) => item.offsetParent !== null && !item.closest('[inert]'),
  );
  if (items.length === 0) {
    event.preventDefault();
    root.focus();
    return;
  }
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === root)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  } else if (!root.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

export function restoreFocus(opener: HTMLElement | null | undefined): void {
  if (opener && opener !== document.body && document.contains(opener)) {
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) return;
  }
  document.querySelector<HTMLElement>('[data-focus-fallback]')?.focus({ preventScroll: true });
}
