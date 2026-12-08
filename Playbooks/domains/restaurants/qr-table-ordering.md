# QR table ordering

- **Situation:** a QR code on each table (منيو QR): guests see the menu, order from their phones, add more later, call the waiter, ask for the bill or pay at the table; "حد صور الـ QR وبيطلب من بيته", fake orders reaching the kitchen, a note that printed garbage or opened the cash drawer, five phones at one table ordering at once, the iftar rush when everyone orders at maghrib.
- **Skip when:** the QR only opens a read-only menu (cache it and stop here); online ordering for delivery or pickup (`domains/restaurants/delivery-orders-zones.md`).
- **Decision:** the static QR identifies a branch table and shows the menu to anyone, but ordering works only inside a table session opened by staff on the POS, bound to the table's open order, with a per-device token; a device's first order waits for waiter approval unless it joined with the session PIN the waiter gives at seating, every line is validated and priced on the server and appended to the table's order under its row lock, and the session dies when the bill closes. Approval mode, PIN use, limits and codes are the owner's or the project's when stated; staff-opened sessions, server-side prices, escaped and control-stripped notes and the branch scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Read-only QR menu; waiters take orders on the POS |
| Standard | Ordering into staff-opened sessions, first-order approval or session PIN, call waiter and request bill, limits |
| Advanced | Pay at table per share, pre-orders fired at iftar, many devices per table, analytics per table |

## Rules

### Minimum — always, never cut

- The QR holds a random public code per table (`Tables.PublicCode`, 16+ characters), never the table's database id; the menu page is public and cached per branch menu version (`domains/restaurants/multi-branch-menus.md`).
- `TableSessions (TenantId, BranchId, TableId, OrderId, PinHash, Status, OpenedBy, OpenedAt, ExpiresAt)` with partial unique `(TenantId, TableId) WHERE "Status" = 'Open'`; only staff open a session (seating the table), and it closes in the same transaction as the order's close or after `ExpiresAt` (default 4 h).
- Ordering without an open session → `409 TABLE_SESSION_CLOSED`; the guest sees "ask the waiter to open the table".
- `SessionDevices (SessionId, TokenHash, Approved, CreatedAt)`; the device token is random, sent as an `HttpOnly`, `Secure`, `SameSite=Lax` cookie, stored hashed, valid only for that session; at most 12 devices per session.
- Guests send item ids, modifiers, quantities (1–20) and a note; prices, 86 checks and modifier rules are the server's (`domains/restaurants/menu-modifiers.md`); totals are recomputed from lines (`domains/restaurants/pos-orders.md`).
- Notes: at most 140 characters, Unicode control characters (including ESC and GS) stripped before storing, rendered as text on KDS screens, the POS and printers (`integrations/escpos-receipt-printers.md`, `security/xss-user-content.md`).
- A device sees only its session's order; any other session, order or table id → `404`.

### Standard — adds

- First order of an unapproved device becomes a `GuestOrderRequests (SessionId, DeviceId, Selections, Status)` row shown on the waiter's POS; approve adds the lines (priced at that moment) and marks the device `Approved`; reject discards it. A device that joined with the 4-digit session PIN (rotated per session, given at seating, compared by hash with attempts limited to 5) is approved at once.
- Owner's mode decides what approved devices do: lines go to the kitchen at once (`SendToKitchen`, `domains/restaurants/kitchen-tickets.md`) or wait for the waiter's send.
- Limits per device and per session: lines per minute, open requests (default 3), "call waiter" and "request bill" once per 2 minutes; over the limit → `429` with `Retry-After` (`backend/reliability/rate-limit.md`).
- Guest-added lines carry `Source = 'QR'` and the device id for void reports; voids after send follow `domains/restaurants/voids-refunds.md` (guests cannot void sent lines).
- Request bill and call waiter are outbox events to the waiter's device over SSE (`backend/api/realtime-sse.md`).

### Advanced — adds

- Pay at table: the gateway amount is the order's remaining amount or a share from `domains/restaurants/split-bills.md`, computed on the server; the session closes only through the normal guarded close.
- Ramadan pre-orders: lines added before maghrib are held as a course and fired at the branch's iftar time for that date, so the kitchen is not flooded at the call to prayer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone photographs the QR and orders from home at night | Table has no open session: `409 TABLE_SESSION_CLOSED`; nothing reaches the kitchen |
| Same photo used while a family is seated at that table | New device without the PIN goes to approval; the waiter rejects; the family's order is untouched |
| Wrong PIN 5 times from one device | Device locked for the session; joining continues only through waiter approval |
| Note `\x1Bp\x00\x19` (drawer-kick bytes) or `<script>` | Control bytes stripped on save, HTML rendered as text: no drawer opens, no script runs on KDS or POS |
| Guest posts `UnitPriceMinor: 1` or a modifier from another item | Price ignored; `400 MODIFIER_NOT_ALLOWED` |
| Item 86'd between viewing and ordering | `409 ITEM_UNAVAILABLE` for that line; the rest of the request is rejected as a whole and the guest re-submits |
| Five phones add lines in the same second | Lines inserted under the order row lock in sequence; totals recomputed each time; all five appear |
| Bill closed while a guest is still on the page | Session `Closed` with the order; the next request → `409 TABLE_SESSION_CLOSED` |
| Device token from table 4 used against table 9's session id | `404`; tokens are bound to their session |
| Data at 100×: 300 branches, iftar minute with 3,000 QR orders | Menu from cache by version; each order is one small transaction on its own table's order row; kitchen sends batched per order; SSE to waiters, no polling |
| Twice / parallel: guest double-taps "order" | `Idempotency-Key` per submit returns the same lines or request; no duplicate food |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ControlChars = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

export function CleanNote(Note: string | undefined) {
  const Clean = (Note ?? "").replace(ControlChars, " ").trim()
  if (Clean.length > 140) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Note", Code: "too_long", Params: { Max: 140 } }])
  return Clean || null
}

export async function GuestOrder(DeviceToken: string, Selections: TGuestSelection[], Note: string | undefined, Now: Date) {
  if (Selections.length < 1 || Selections.length > 30) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Items", Code: "out_of_range", Params: { Max: 30 } }])
  const CleanedNote = CleanNote(Note)
  return db.transaction(async (Tx) => {
    const [D] = await Tx.select({ DeviceId: SessionDevices.Id, Approved: SessionDevices.Approved, Session: TableSessions })
      .from(SessionDevices).innerJoin(TableSessions, eq(TableSessions.Id, SessionDevices.SessionId))
      .where(and(eq(SessionDevices.TokenHash, HashToken(DeviceToken)), eq(TableSessions.Status, "Open"), gt(TableSessions.ExpiresAt, Now)))
    if (!D) throw new AppError("TABLE_SESSION_CLOSED", 409)
    const S = D.Session
    if (!D.Approved) {
      const [Req] = await Tx.insert(GuestOrderRequests).values({ TenantId: S.TenantId, SessionId: S.Id, DeviceId: D.DeviceId, Selections, Note: CleanedNote, Status: "Pending" }).returning()
      await Enqueue(Tx, S.TenantId, "Qr.ApprovalNeeded", { RequestId: Req.Id, TableId: S.TableId })
      return { Pending: Req.Id }
    }
    const [O] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, S.TenantId), eq(Orders.BranchId, S.BranchId), eq(Orders.Id, S.OrderId), eq(Orders.Status, "Open"))).for("update")
    if (!O) throw new AppError("TABLE_SESSION_CLOSED", 409)
    const Lines = await PriceSelections(Tx, S.TenantId, S.BranchId, Selections, Now)
    await Tx.insert(OrderLines).values(Lines.map((L) => ({ ...L, TenantId: S.TenantId, OrderId: O.Id, Status: "Active", Source: "QR", Notes: CleanedNote })))
    await RecalculateOrder(Tx, O)
    return { Added: Lines.length }
  })
}
```

`PriceSelections` runs `ValidateSelections` and the branch price resolution of `domains/restaurants/menu-modifiers.md` and throws `409 ITEM_UNAVAILABLE` for an 86'd item, rolling back the whole request. `HashToken` is SHA-256 of the random token; the lookup goes through the unique index on `TokenHash`. The control-character set also removes bidirectional overrides, so a note cannot reorder text on the KDS.

## Verify

- [ ] `[M]` With no open session, the order endpoint returns 409 and creates nothing.
- [ ] `[M]` A note with ESC/GS bytes prints as plain text and never opens the drawer.
- [ ] `[S]` A new device without the PIN produces an approval request, not kitchen tickets.
- [ ] `[S]` Closing the bill invalidates every device token of that session.
- [ ] `[S]` Five parallel guest orders on one table all land with correct totals.
- [ ] `[A]` Pre-orders placed before maghrib reach the kitchen at the iftar time for that date.

## Pitfalls

- **Ordering allowed for anyone who scans** → prank and competitor orders cooked and wasted → staff-opened sessions plus approval.
- **QR encoding the table id** → enumerate ids to order on every table → random public code.
- **Printing notes raw** → printer commands injected (cut, drawer pulse) → strip control characters.
- **Trusting the cart total from the phone** → 1-piaster orders → server pricing.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/menu-modifiers.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/split-bills.md` · `domains/restaurants/multi-branch-menus.md` · `integrations/escpos-receipt-printers.md` · `security/xss-user-content.md`
