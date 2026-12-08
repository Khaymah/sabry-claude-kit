# POS touch UI

- **Situation:** the cashier screen of a shop, café or restaurant on a touch terminal or tablet: product tiles by category, the order panel, quantity and cash keypads, "cash 200, change 35", a USB barcode scanner, cashier PIN lock, manager approval for a void, "the cashier tapped twice and got two items", the screen dimming mid-shift, working when the internet drops, Arabic on a 10-inch screen.
- **Skip when:** the customer-facing web shop (`frontend/cart-ui.md`, `frontend/checkout-ui.md`). Order, pricing and split rules: `domains/restaurants/pos-orders.md`; offline sync: `domains/restaurants/offline-pos.md`; voids and approvals: `domains/restaurants/voids-refunds.md`; shifts and cash: `domains/restaurants/cash-drawer-shifts.md`; receipt rendering: `domains/restaurants/receipts.md`; general touch rules: `frontend/touch-mobile-web.md`.
- **Decision:** the POS is a full-screen touch app with large targets (at least 64 px tiles, 56 px keypad keys), no hover and no free-text inputs on the main path: products come from tiles, a search, or the barcode scanner (read as fast keystrokes and mapped from `event.code`), quantities and cash from an on-screen keypad. Every line is priced and every payment recorded by the server (or by the offline outbox rules), each tap that creates something carries a client id so repeats are no-ops, and change is computed from integer minor units. Tile sizes, timings and labels are defaults when the project has none; the owner's workflow and the project's POS components win. Server pricing, server-verified manager approval and idempotent writes stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One terminal, always online, tiles plus order panel, cash only |
| Standard | Barcode scanner, keypads, card and wallet tenders, cashier PIN lock, manager approval, receipt printing, offline banner |
| Advanced | Offline selling with local catalogue and outbox, customer display, several terminals per branch, kitchen routing |

## Rules

### Minimum — always, never cut

- Prices, discounts, VAT and totals are the server's; the panel shows the line as "pending" until the server (or the offline engine) has priced it. The terminal never sends a price.
- Every add, payment and close carries a client-generated id (UUIDv7 per `domains/restaurants/offline-pos.md`); a double tap, a retry or a replay after reconnect creates nothing new.
- Change = tendered − total in integer minor units (`bigint`); tendered must be ≥ total for cash-only, the server records both and the change.
- Destructive actions (void a sent line, refund, open drawer without sale, discount above the cashier's limit) open an approval dialog whose PIN is checked by the server in the same request; the client never sends `Approved: true`.
- The terminal is registered to a branch and the cashier's session to a shift; the screen shows both, and an expired session locks to the PIN screen without losing the open order.

### Standard — adds

- Layout: categories as a horizontal tab strip, product grid in the middle, order panel on the side that is `end` in the reading direction (left in Arabic), total and Pay always visible at the bottom of the panel.
- Tiles: name in two lines max (`line-clamp-2`), price, optional image with fixed aspect; `touch-action: manipulation` removes double-tap zoom; `select-none` on tiles and keys; pressed state on `:active`.
- Quantity and cash use the on-screen keypad (digits, 00, backspace, clear); fields fed by it are not focusable text inputs (`inputMode="none"` where an input is needed), so the system keyboard never covers the screen.
- Quick tender buttons: exact amount and the next banknotes above the total (EGP 50, 100, 200, 500 by default from branch settings); the change shows large and is announced.
- Barcode scanner (keyboard wedge): keystrokes less than 50 ms apart ending with Enter, at least 6 characters, are a scan; map each key from `event.code` (Arabic layout would otherwise turn letters into Arabic characters); a scan adds the product or shows "غير موجود" with a sound; plain-key shortcuts are off (`frontend/keyboard-shortcuts.md`).
- Guard against ghost taps: the Pay and Close buttons disable while pending; any tap while a dialog is open goes to the dialog; tiles ignore a second tap on the same tile within 300 ms only when the item is not quantity-stackable.
- Cashier lock: after 2 minutes idle (setting) or on "قفل", the PIN screen covers everything; unlocking keeps the order; switching cashier keeps the order on the original cashier unless transferred.
- Keep the screen awake with the Screen Wake Lock API while a shift is open (re-request on `visibilitychange`), and stop pull-to-refresh with `overscroll-behavior: none` on the root.
- Connection: a persistent banner shows online, offline (with the number of queued operations) or syncing; offline rules decide what is allowed (`domains/restaurants/offline-pos.md`).
- Printing: receipts through the branch print bridge or the browser print page (`frontend/print-pages-web.md`); a failed print offers Reprint without touching the order.
- Text at least 18 px, contrast AA, numbers with `tabular-nums`; colour plus icon for line states (pending, sent to kitchen, voided).

### Advanced — adds

- Local catalogue in IndexedDB refreshed by delta sync (`backend/api/delta-sync-endpoints.md`) for instant search and offline selling; prices in it carry their version and the server re-checks at sync.
- Customer-facing display (second screen) receives the order through `BroadcastChannel` on the same machine; it never shows cashier-only data.
- Several terminals on one table follow the order `Version`; a stale terminal gets `409 EDIT_CONFLICT` and reloads the order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cashier taps a tile twice quickly (Twice / parallel) | Two taps add quantity 2 when the product stacks (visible in the panel); a retried request reuses its line id, so a network retry never adds a third |
| Pay pressed twice | One payment: button disabled while pending and the payment id is reused; the server answers the second with the stored payment |
| Total ٤٦٥٫٠٠, customer gives ٥٠٠ | Change ٣٥٫٠٠ computed as `50000n − 46500n`; recorded with the payment |
| Scanner reads `6221234567890` while the Arabic layout is active | Mapped from `event.code` to digits; the product is added; nothing is typed into any field |
| Scanner reads a code with letters (`ABC-123`) on the Arabic layout | `KeyA`… mapped to `A`…; the lookup succeeds |
| Unknown barcode | Error tone and "باركود غير معروف" toast; nothing added; the code is not logged with customer data |
| Cashier tries to void a line sent to the kitchen | Approval dialog; a wrong PIN returns `401`, handled by the dialog itself (never the session-expired path, so the cashier stays signed in), and the dialog stays open with the attempts left; the fifth wrong PIN locks that approver for 15 minutes (server rule); the line stays |
| Attacker edits the request to set a line price to 1 | The server ignores client prices and reprices; the order total is unchanged |
| Internet drops mid-order | Banner turns offline; selling continues within the offline rules; queued operations sync in order when back, each applied once |
| Data at 100×: 20,000 SKUs and 600 orders a day per terminal | Tiles show one category at a time (or virtualised); search and scans hit the local catalogue index in under 50 ms; the panel holds one open order, history is a separate screen |
| Screen goes to sleep during a slow hour | Wake lock keeps it on during an open shift; if the browser released it, it is re-requested on return |
| Two terminals edit the same table | The second write with an old `Version` gets `409 EDIT_CONFLICT`; the terminal reloads the order and shows what changed |

## Example — Standard, React

```tsx
export function CodeToChar(Code: string, Shift: boolean) {
  if (/^Digit[0-9]$/.test(Code)) return Code.slice(5)
  if (/^Numpad[0-9]$/.test(Code)) return Code.slice(6)
  if (/^Key[A-Z]$/.test(Code)) return Shift ? Code.slice(3) : Code.slice(3).toLowerCase()
  return ({ Minus: "-", NumpadSubtract: "-", Period: ".", Slash: "/", Space: " " } as Record<string, string>)[Code] ?? ""
}

export function useBarcodeScanner(OnScan: (Code: string) => void, Enabled = true) {
  const Buffer = useRef({ Text: "", Last: 0 })
  const ScanRef = useRef(OnScan)
  ScanRef.current = OnScan
  useEffect(() => {
    if (!Enabled) return
    const OnKeyDown = (Event: KeyboardEvent) => {
      const Now = Event.timeStamp
      const State = Buffer.current
      if (Now - State.Last > 50) State.Text = ""
      State.Last = Now
      if (Event.code === "Enter" || Event.code === "NumpadEnter") {
        if (State.Text.length >= 6) {
          Event.preventDefault()
          ScanRef.current(State.Text)
        }
        State.Text = ""
        return
      }
      const Char = CodeToChar(Event.code, Event.shiftKey)
      if (Char && State.Text.length < 64) State.Text += Char
    }
    window.addEventListener("keydown", OnKeyDown, { capture: true })
    return () => window.removeEventListener("keydown", OnKeyDown, { capture: true })
  }, [Enabled])
}

export function ChangeDue(TotalMinor: bigint, TenderedMinor: bigint) {
  if (TenderedMinor < TotalMinor) return { Ok: false as const, ShortMinor: TotalMinor - TenderedMinor }
  return { Ok: true as const, ChangeMinor: TenderedMinor - TotalMinor }
}

export function QuickTenders(TotalMinor: bigint, NotesMinor: bigint[]) {
  const Above = NotesMinor.filter((Note) => Note > TotalMinor).slice(0, 3)
  const Rounded = NotesMinor.map((Note) => ((TotalMinor + Note - 1n) / Note) * Note).filter((V) => V > TotalMinor)
  return [...new Set([TotalMinor, ...Above, ...Rounded])].sort((A, B) => (A < B ? -1 : 1)).slice(0, 5)
}
```

The main screen has no focused text field and plain-key shortcuts are off on it, so scanned characters trigger nothing; the hook listens in the capture phase and consumes the final Enter, so the burst becomes one lookup. When the search field is open, the scan lands there too and the search clears itself after the lookup. Keys typed slowly by a person reset the buffer after 50 ms and behave normally. `NotesMinor` comes from branch settings (`5000n, 10000n, 20000n, 50000n` for EGP 50–500). `ChangeDue` feeds the large change display; the payment request sends `TenderedMinor` as a string and the server stores both values. Other stacks: a native wrapper (Capacitor, Electron) may read the scanner as a HID device instead, with the same lookup and idempotency rules; the Barcode Detection API covers camera scanning.

## Verify

- [ ] `[M]` Double-tap Pay on a throttled network: one payment row.
- [ ] `[M]` Change a line price in the request: the server total is unchanged.
- [ ] `[S]` With the Arabic layout active, scan an EAN-13 and a Code 128 with letters: both products are added.
- [ ] `[S]` Type a quantity on the keypad: the system keyboard never opens.
- [ ] `[S]` Leave the terminal idle 2 minutes: PIN screen; after unlock the order is intact.
- [ ] `[S]` Void a sent line with a wrong PIN: `401`, line unchanged.
- [ ] `[A]` Pull the network cable, sell three orders, reconnect: each syncs once, in order.

## Pitfalls

- **Text inputs for quantity and cash** → system keyboard covers half the screen → on-screen keypad.
- **Reading the scanner with `event.key`** → Arabic letters in codes → `event.code`.
- **Change computed with floats** → `0.1 + 0.2` errors on the drawer → `bigint` minor units.
- **Manager approval as a client flag** → any cashier voids anything → server-checked PIN.
- **Hover-only states and small icons** → missed taps and wrong items → 64 px tiles, pressed states.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/offline-pos.md` · `domains/restaurants/voids-refunds.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/receipts.md` · `frontend/touch-mobile-web.md` · `frontend/keyboard-shortcuts.md` · `frontend/print-pages-web.md`
