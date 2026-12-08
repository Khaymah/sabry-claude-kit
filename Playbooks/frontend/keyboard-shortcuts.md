# Keyboard shortcuts

- **Situation:** power users and data-entry staff want shortcuts: "N for new invoice", "Ctrl+S to save", "G then O to go to orders", "? shows the list", "the shortcut doesn't work with the Arabic keyboard", "pressing a letter in a field triggered an action", "the screen reader stopped working", shortcuts firing behind an open dialog.
- **Skip when:** the screen has a handful of buttons used occasionally. The Ctrl/⌘+K palette: `frontend/command-palette.md`; arrow-key behaviour inside menus, tabs and grids comes from the component library (`frontend/accessibility.md`).
- **Decision:** one document-level keydown listener reads a registry of shortcuts declared by the mounted screens; letters match on `event.code` (the physical key) so the Arabic layout works, the modifier is ⌘ on Apple and Ctrl elsewhere, only the top scope is active (an open dialog silences the page), plain-key shortcuts never fire while typing and can be turned off, and every shortcut runs the same handler as a visible button, with the same permission and confirmation. The default combos are suggestions when the project has none; the project's shortcut map wins. A shortcut is never the only way to do something and never bypasses a check.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few modifier shortcuts (save, search) and Escape to close |
| Standard | Registry with scopes, plain-key and sequence shortcuts, help dialog from the registry, user setting to turn single keys off |
| Advanced | User-remappable shortcuts saved as a preference, per-role shortcut sets for heavy data entry |

## Rules

### Minimum — always, never cut

- Match letters and digits on `event.code` (`KeyN`, `Digit1`), never `event.key`: on the Arabic layout `key` is `"ى"` for the N key. Show the label from the code ("N"), not the Arabic character.
- Mod = `metaKey` on macOS and iOS, `ctrlKey` elsewhere; show "⌘" or "Ctrl" accordingly. The other key (Ctrl on a Mac, Windows key elsewhere) matches nothing, so Ctrl+S on a Mac never fires the plain `S` shortcut.
- Skip when `event.defaultPrevented`, `event.isComposing`, or the target is inside `[data-own-shortcuts]` (rich text editors, code editors, maps).
- Plain-key shortcuts (no Mod or Alt) never fire when focus is in `input`, `textarea`, `select` or `[contenteditable]`.
- Never override browser and assistive-technology keys: Ctrl/⌘ + L, T, W, N, Tab, R, F, P, Q, plus F5, F6 and Alt+arrows. Ctrl/⌘+S is allowed only on screens that save.
- The shortcut calls the visible button's handler: disabled button → no-op, permission hidden → not registered, destructive → opens the same confirm dialog (`frontend/modals-dialogs.md`).

### Standard — adds

- Registry entries: `Id`, `Combo` (`"Mod+KeyS"`, `"Shift+Slash"`, `"KeyG KeyO"`), `Scope`, `Label` (from the catalog), `Run`. Screens register on mount and unregister on unmount; two entries with the same combo in the same scope log a development warning.
- Scopes form a stack: `Global` at the bottom, a page scope, then dialogs and drawers on top. Only the top scope and `Global` are matched, and `Global` is skipped while a modal is open.
- Sequences ("G then O") reset after 1 s or on any non-matching key; the first key of a sequence never does anything by itself.
- Ignore `event.repeat` for actions (holding N must not create 30 invoices); allow it only for movement shortcuts.
- Help dialog on `?` (`Shift+Slash` by code) lists the shortcuts of the active scopes, generated from the registry, grouped by screen; a "Keyboard shortcuts" item in the user menu opens the same dialog.
- Settings has "اختصارات الحرف الواحد" on by default for staff roles, off for public users; when off, only Mod and Alt combos work (WCAG 2.1.4).
- Buttons with a shortcut carry `aria-keyshortcuts="Control+S"` (or `Meta+S`) and show the hint in their tooltip.
- In RTL, "next" and "previous" on a horizontal list map to ArrowLeft and ArrowRight mirrored; vertical lists keep ArrowDown as next.

### Advanced — adds

- Remapping UI that records a combo by code, checks it against the reserved list and existing entries, and saves it as a user preference (`backend/workflows/user-preferences-settings.md`).
- Data-entry grids: Enter moves down, Tab moves across, Ctrl/⌘+Enter saves the row (`frontend/inline-editing-grid.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic keyboard layout, user presses the N key | `code` is `KeyN`: "new invoice" opens; the label shows "N" |
| User types "n" inside the customer name field | Nothing fires; the letter is typed |
| Arabic IME composition, Enter confirms a suggestion | `isComposing` is true: no save, no submit |
| User holds N for two seconds (Twice / parallel) | `repeat` events ignored: one dialog; the dialog's own save is guarded against double submit |
| Ctrl/⌘+S pressed twice quickly on a form | The form's `isSubmitting` guard sends one request (`frontend/forms.md`) |
| Dialog open, user presses G then O | Page and global shortcuts are inactive; nothing navigates behind the dialog |
| Cashier without the refund permission presses the refund shortcut, or a user runs the handler from DevTools | Not registered for that role: nothing happens; a forced call reaches the API, which refuses it (`403`, or `404` for another tenant's record); the shortcut never grants anything |
| Shortcut for "delete" pressed with a row selected | The confirm dialog opens with focus on Cancel; nothing is deleted by the key alone |
| Screen-reader user in browse mode presses H | The reader moves by heading; single-key shortcuts are off for that user or work only when focus is in the app region |
| Barcode scanner types `6221234567890` then Enter on a POS screen | Plain-key shortcuts are off on scanning screens, so the digits trigger nothing; the scanner hook turns the burst ending in Enter into one lookup (`frontend/pos-touch-ui.md`) |
| Data at 100×: a page with 300 rows each offering actions | One document listener and one `Map` lookup per key press; rows do not register their own listeners; actions apply to the focused or selected row |
| Rich text editor uses Ctrl/⌘+K for links | Editor marks itself `data-own-shortcuts`; the palette does not open |

## Example — Standard, React

```tsx
type Shortcut = { Id: string; Combo: string; Scope: string; Label: string; Run: () => void; AllowRepeat?: boolean }

const Registry = new Map<string, Shortcut>()
const ScopeStack: { Name: string; Modal: boolean }[] = [{ Name: "Global", Modal: false }]
const IsApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
let Pending = ""
let PendingTimer: ReturnType<typeof setTimeout> | undefined

export function ComboOf(Event: KeyboardEvent) {
  const Mod = IsApple ? Event.metaKey : Event.ctrlKey
  return [Mod && "Mod", Event.altKey && "Alt", Event.shiftKey && "Shift", Event.code].filter(Boolean).join("+")
}

const IsTyping = (Target: EventTarget | null) =>
  Target instanceof HTMLElement && (Target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(Target.tagName))

export function OnKeyDown(Event: KeyboardEvent, SingleKeysEnabled: boolean) {
  if (Event.defaultPrevented || Event.isComposing || (IsApple ? Event.ctrlKey : Event.metaKey)) return
  if (Event.target instanceof Element && Event.target.closest("[data-own-shortcuts]")) return
  const Combo = ComboOf(Event)
  const Plain = !Combo.includes("Mod") && !Combo.includes("Alt")
  if (Plain && (!SingleKeysEnabled || IsTyping(Event.target))) return
  const Top = ScopeStack[ScopeStack.length - 1]
  const Active = new Set(Top.Modal ? [Top.Name] : [Top.Name, "Global"])
  const Candidate = Pending ? `${Pending} ${Combo}` : Combo
  const Matches = [...Registry.values()].filter((S) => Active.has(S.Scope))
  const Hit = Matches.find((S) => S.Combo === Candidate)
  clearTimeout(PendingTimer)
  Pending = ""
  if (Hit) {
    Event.preventDefault()
    if (!Event.repeat || Hit.AllowRepeat) Hit.Run()
    return
  }
  if (Matches.some((S) => S.Combo.startsWith(`${Candidate} `))) {
    Pending = Candidate
    PendingTimer = setTimeout(() => { Pending = "" }, 1000)
  }
}

export function useShortcut(Item: Shortcut, Enabled = true) {
  const RunRef = useRef(Item.Run)
  RunRef.current = Item.Run
  useEffect(() => {
    if (!Enabled) return
    Registry.set(Item.Id, { ...Item, Run: () => RunRef.current() })
    return () => { Registry.delete(Item.Id) }
  }, [Item.Id, Item.Combo, Item.Scope, Enabled])
}
```

The root layout adds one `keydown` listener on `document` that calls `OnKeyDown` with the user's setting; dialogs push `{ Name, Modal: true }` on open and pop it on close. `Enabled` is `false` when the button is hidden by permission or disabled, so the shortcut follows the button. A screen with 300 rows scans a registry of a few dozen entries per key press. `navigator.platform` is deprecated but still the widely supported signal; `navigator.userAgentData.platform` can replace it where available. Other stacks: `react-hotkeys-hook` with `useKey: false` matches on code and offers scopes and `enableOnFormTags`; the same rules apply.

## Verify

- [ ] `[M]` With the Arabic layout active, every letter shortcut works.
- [ ] `[M]` Typing in any field never triggers a plain-key shortcut.
- [ ] `[M]` Ctrl/⌘+T, L and W still do what the browser does.
- [ ] `[S]` Open a dialog: page shortcuts stop; close it: they work again.
- [ ] `[S]` Hold N: one action. `?` lists exactly the active shortcuts.
- [ ] `[S]` Turn single keys off in settings: N does nothing, Ctrl/⌘+S still saves.
- [ ] `[A]` Remap "new invoice" to Alt+N; the help dialog shows the new combo.

## Pitfalls

- **`event.key === "n"`** → dead on the Arabic layout → `event.code`.
- **A listener per component** → duplicate actions and leaks → one listener, a registry.
- **Shortcut calls the API directly** → skips the confirm and permission of the button → call the button's handler.
- **Single-letter shortcuts with no off switch** → screen reader and speech users trigger actions by accident → setting, off for the public.
- **Hard-coding "Ctrl" in hints** → wrong on Mac → platform label.

## Related

`frontend/command-palette.md` · `frontend/accessibility.md` · `frontend/modals-dialogs.md` · `frontend/forms.md` · `frontend/inline-editing-grid.md` · `backend/workflows/user-preferences-settings.md`
