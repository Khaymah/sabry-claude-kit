# Touch and mobile web

- **Situation:** a web app used with fingers on phones and tablets: sales reps, drivers, waiters, customers on a mobile store, "the buttons are too small", "the page zooms when I tap an input", "the keyboard covers the field", "the wrong keyboard appears for the phone number", swipe to delete, long press, double taps that submit twice, "the tooltip never shows on the phone", "scrolling is janky on cheap Android". Layout across widths: `frontend/responsive-layouts.md`.
- **Skip when:** the screen is desktop-only by contract (a back-office admin tool nobody opens on a phone).
- **Decision:** every control is usable by touch alone: targets at least 44 × 44 px for primary actions, nothing that needs hover, every gesture (swipe, long press, drag) duplicated by a visible button, inputs that open the right keyboard (`type`, `inputMode`, `enterKeyHint`, `autoComplete`), input text at 16 px so iOS does not zoom, and pointer events with `touch-action` set only on the elements that handle gestures. Taps that change data are guarded against double taps on the client and deduplicated on the server. The project's touch components and gesture library win over the defaults below; target size, gesture alternatives and server-side deduplication stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any page a phone user may open |
| Standard | Field staff, mobile store or booking flows, tablet POS in a browser |
| Advanced | Custom gestures, offline field use, low-end Android as the main device |

## Rules

### Minimum — always, never cut

- Primary actions at least 44 × 44 px, other targets at least 24 × 24 px with 8 px between them (WCAG 2.2 2.5.8).
- Nothing important only on hover: Tailwind v4 applies `hover:` only on devices that can hover, so hover-only menus and tooltips never appear on touch. Tooltips also open on focus and tap and never hold the only copy of information.
- Inputs: `type="email"`, `type="tel"` with `inputMode="tel"`, `inputMode="decimal"` for amounts, `inputMode="numeric"` for codes, `autoComplete` set (`one-time-code`, `tel`, `street-address`), `enterKeyHint` (`next`, `search`, `send`). Normalise Arabic digits the keyboard may send (`frontend/forms.md`).
- Input font size at least 16 px (`text-base`); never disable zoom to stop the iOS focus zoom.
- A tap that creates, pays or sends disables its button until the server answers and carries an idempotency key, so a double tap is one action (`frontend/optimistic-ui.md`).
- The app sends `Content-Security-Policy: frame-ancestors 'self'` (or `'none'`) so a hostile page cannot frame it and trick taps (`security/headers-cors-csrf.md`).

### Standard — adds

- Every gesture has a visible alternative: swipe-to-delete rows also show a delete button in the row menu; drag has "Move to…"; long press opens a menu that a menu button also opens (WCAG 2.5.1, 2.5.7).
- Destructive swipes do not delete at once: they reveal the button, or delete with Undo (`frontend/toasts-feedback.md`).
- Use pointer events (`onPointerDown`, `onPointerMove`, `onPointerUp`, `onPointerCancel`), not separate touch and mouse handlers; handle `pointercancel` (the browser took over for scrolling).
- `touch-action: pan-y` on horizontally swipeable rows, so vertical scrolling still works; never `preventDefault` on `touchmove` at the document level.
- Drawers, sheets and modals use `overscroll-behavior: contain` so scrolling inside them does not scroll or pull-to-refresh the page.
- The on-screen keyboard must not hide the focused field: no fixed footer over inputs; the focused field scrolls into view (`scrollIntoView({ block: "center" })` after the `visualViewport` resize).
- Camera capture for receipts and IDs: `<input type="file" accept="image/*" capture="environment">`, then the normal upload flow (`frontend/file-upload-ui.md`).
- In lists that scroll, avoid `backdrop-blur` and large shadows on every item; they drop frames on low-end Android.

### Advanced — adds

- Custom gestures go through one library (`@use-gesture/react` or the project's) with thresholds (swipe at 30 % of the row width or a fast flick) and RTL-aware direction (a swipe toward the end edge is "back": left to right in English, right to left in Arabic).
- Haptic feedback with `navigator.vibrate` only as an extra where supported; never the only signal (iOS Safari does not support it).
- Measure INP on real phones (`frontend/web-performance.md`); keep tap handlers under 50 ms of main-thread work.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver double-taps "Delivered" on a slow 3G connection | First tap disables the button; one request with an idempotency key; a retried request returns the same result |
| User taps an input with `text-sm` (14 px) on iPhone | Not allowed: inputs are 16 px; no page zoom on focus |
| Price list shows cost in a hover tooltip | On the phone the tooltip opens on tap and focus; the cost is also on the detail screen; nothing only on hover |
| Swipe on a row in an Arabic layout | The row slides toward the start edge (right in Arabic) to reveal the action at the end edge, mirroring English; the action matches the row menu's; vertical scroll still works through `touch-action: pan-y` |
| Swipe gesture cancelled because the user started scrolling | `pointercancel` resets the row; no half-open row, no accidental delete |
| On-screen keyboard opens over the address field in a bottom sheet | The sheet resizes with the visual viewport and scrolls the field into view; the Save button stays reachable |
| Hostile site frames the app to trick a "Confirm transfer" tap | `frame-ancestors` blocks the frame; the page does not render inside it |
| Android keyboard sends Arabic-Indic digits in a numeric field | Normalised to ASCII before validation; the value is accepted |
| Data at 100×: list of 2,000 orders on a low-end phone | Paginated or virtualised; items without blur or heavy shadows; scroll stays above 50 fps |
| Twice / parallel: user taps "Add to cart" on two products rapidly | Each tap is its own request with its own key; neither button blocks the other; both appear once in the cart |
| Long press on a product image opens the system menu instead of ours | `-webkit-touch-callout: none` only on the element that has our long-press menu; a visible menu button does the same |

## Example — Standard, Next.js + React

```tsx
"use client"

import { useRef, useState } from "react"

export function SwipeRow({ Dir, OnArchive, Children, ArchiveLabel }: { Dir: "rtl" | "ltr"; OnArchive: () => void; Children: React.ReactNode; ArchiveLabel: string }) {
  const Start = useRef<number | null>(null)
  const [Offset, SetOffset] = useState(0)
  const [Open, SetOpen] = useState(false)
  const Sign = Dir === "rtl" ? 1 : -1
  const Reset = () => { Start.current = null; SetOffset(0) }
  return (
    <div className="relative overflow-hidden">
      <button type="button" onClick={OnArchive} className="absolute inset-y-0 end-0 min-w-24 bg-danger px-4 text-danger-fg">{ArchiveLabel}</button>
      <div
        className="relative bg-surface transition-transform [touch-action:pan-y]"
        style={{ transform: `translateX(${Open ? Sign * 96 : Offset}px)` }}
        onPointerDown={(E) => { if (E.pointerType !== "mouse") Start.current = E.clientX }}
        onPointerMove={(E) => { if (Start.current !== null) SetOffset(Math.max(0, (E.clientX - Start.current) * Sign) * Sign) }}
        onPointerUp={() => { SetOpen(Math.abs(Offset) > 64); Reset() }}
        onPointerCancel={Reset}
      >
        {Children}
      </div>
    </div>
  )
}

export function PhoneField({ Id, Label }: { Id: string; Label: string }) {
  return (
    <>
      <label htmlFor={Id}>{Label}</label>
      <input id={Id} type="tel" inputMode="tel" autoComplete="tel" enterKeyHint="next" dir="ltr" className="min-h-11 w-full text-base" />
    </>
  )
}
```

The swipe only reveals the Archive button; archiving is a tap on it, and the same action is in the row's menu for keyboard and mouse users. Other stacks: React Native and Flutter have their own touch systems (`mobile/INDEX.md`); the alternative-to-gesture and double-tap rules stay.

## Verify

- [ ] `[M]` Every primary action measures at least 44 × 44 px in phone emulation.
- [ ] `[M]` No input below 16 px; tapping one on iOS does not zoom.
- [ ] `[M]` Double-tapping a submit sends one request (network tab).
- [ ] `[S]` Every swipe and long-press action is reachable from a visible button.
- [ ] `[S]` The phone, amount and OTP fields open the matching keyboard on Android and iOS.
- [ ] `[A]` INP under 200 ms on a low-end Android device for the main tap actions.

## Pitfalls

- **Hover-only menus** → unreachable on phones → tap and focus too.
- **`touchmove` `preventDefault` on the page** → scrolling breaks → `touch-action` on the gesture element.
- **Swipe deletes immediately** → accidental data loss while scrolling → reveal the button or undo.
- **Small input text** → iOS zooms on every focus → 16 px.
- **Gesture-only actions** → keyboard and switch users locked out → visible alternatives.

## Related

`frontend/responsive-layouts.md` · `frontend/accessibility.md` · `frontend/forms.md` · `frontend/phone-input.md` · `frontend/optimistic-ui.md` · `frontend/web-performance.md` · `security/headers-cors-csrf.md`
