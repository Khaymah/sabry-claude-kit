# Charging restaurant and outlet bills to the room

- **Situation:** a guest in the hotel restaurant, bar, spa, minibar or laundry says "على الاوضة" (charge to room 512): the POS posts the check to the guest's folio, room number and name check, guests who must pay cash, credit limits, the POS retried after a timeout, a charge arriving after the guest checked out, voiding a posted check, reconciling outlet sales with the PMS.
- **Skip when:** the outlets are not in a hotel, or room charge is not offered (every check is paid at the table: `domains/restaurants/pos-orders.md`). The folio model itself: `domains/hospitality/reservations-folio.md`.
- **Decision:** outlets post to a room only through one PMS endpoint, authenticated as the outlet's own service account scoped to one property, which finds the in-house reservation by room number plus guest surname, checks with the folio row locked that the routed window accepts the charge group (no-post flag) and that balance plus this check stays within the credit limit, then posts the POS's net, service and VAT lines exactly as sent with the source key `(OutletId, CheckId)` on the property's business date; the POS closes the check with the `RoomCharge` tender only after success. Lookup rules, limits and codes the owner or project already uses win; the idempotent source key, the folio lock and the outlet scope are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One restaurant and one bar posting to rooms in the same system |
| Standard | Several outlets, credit limits and no-post guests, late charges, daily reconciliation |
| Advanced | Third-party POS interfaces (FIAS/HTNG), offline outlets, all-inclusive consumption tracking |

## Rules

### Minimum — always, never cut

- The outlet's identity, property and tenant come from its service account (`backend/auth/service-accounts.md`), never from the request body. Another property's room or another tenant → `404 ROOM_GUEST_NOT_FOUND`.
- Lookup = an `InHouse` room assignment for the room number at that property joined to a reservation guest whose surname matches after `NameKeyV2` folding (`domains/egypt/arabic-text-search.md`). Wrong room and wrong name give the same `404 ROOM_GUEST_NOT_FOUND`, so the endpoint does not reveal who is in a room.
- Failed lookups are rate limited per outlet (default 20 per 10 minutes) → `429` and an alert; a bar terminal cannot walk the room list.
- The POS sends `CheckId`, `TotalMinor` and lines by charge group with their net, service and VAT amounts from its own order snapshot (`domains/restaurants/pos-orders.md`). The PMS validates that they add up, nets are positive, taxes not negative and there are 1–20 lines (`400 VALIDATION_FAILED`) and posts them as sent, as a parent line plus child lines; it never recomputes outlet taxes, or the guest pays them twice.
- The source key is `SourceType = 'PosCheck'`, `SourceId = OutletId:CheckId:ChargeGroup` on the group's net line and its tax lines; a repeat returns the first posting's result with `200`, balance moved once.
- With the folio locked: a window flagged `NoPost` (cash guest, no guarantee) → `409 POSTING_NOT_ALLOWED`; `BalanceMinor + TotalMinor > CreditLimitMinor` → `409 CREDIT_LIMIT_EXCEEDED`; a closed folio → `409 FOLIO_CLOSED`.
- `BusinessDate` is the property's, read under the share lock (`domains/hospitality/night-audit.md`), whatever the outlet's clock or shift date says.
- The POS keeps the check open until the PMS commits; on any error it shows the code and the waiter takes another tender.

### Standard — adds

- Routing picks the window for the charge group (company pays room, guest pays F&B) (`domains/hospitality/reservations-folio.md`); the response returns the window number, never the folio's other lines.
- Several reservations in one room (sharers) matching the surname → `409 ROOM_GUEST_AMBIGUOUS` with first-name initials and reservation numbers to choose from; the next call names the reservation.
- A void of a posted check is a reversal through the same endpoint with `ReversesCheckId`, allowed while the folio is open and audited with the outlet user.
- Late charges after check-out: the outlet receives `409 FOLIO_CLOSED`; front office posts the check to a late-charge receivable for the guest or company and charges the stored card guarantee by job, or writes it off with approval; an issued invoice is never reopened.
- The guest's signed slip (image or POS reference) is stored with the line for disputes.
- Daily reconciliation per business date: POS `RoomCharge` tenders per outlet = PMS `PosCheck` postings per outlet; any difference is listed by check id.

### Advanced — adds

- Vendor interfaces (Oracle FIAS, HTNG) run in an adapter that maps their messages to this endpoint; the adapter holds no business rules.
- Offline outlets queue postings with their `CheckId`; replay is safe thanks to the source key; a queued posting that later hits `FOLIO_CLOSED` goes to the late-charge list.
- All-inclusive: consumption is recorded for statistics in its own table at zero price; nothing is posted to the folio.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Waiter types room 512 instead of 521 | Surname does not match → `404 ROOM_GUEST_NOT_FOUND`; nothing posted; the waiter asks again |
| POS times out and retries the same check | Same `OutletId:CheckId` → the first posting's lines returned, `200`, balance moved once |
| Guest checked in with cash and no card | Window `NoPost` → `409 POSTING_NOT_ALLOWED`; the guest pays at the table |
| Balance 9,500.00, limit 10,000.00, check 800.00 | `409 CREDIT_LIMIT_EXCEEDED`; front office takes a payment or raises the limit with permission |
| Check posted while the guest is checking out | Both lock the folio: posted first → check-out sees the balance; check-out first → `409 FOLIO_CLOSED`, late-charge flow |
| POS sends net 1,000.00, service 120.00, VAT 156.80, total 1,300.00 | `400 VALIDATION_FAILED`; lines must sum to the total |
| Someone at the bar tries room numbers with common surnames | After 20 failures in 10 minutes → `429`, alert to the duty manager |
| Outlet credentials of property A used for a room at property B or another tenant | `404 ROOM_GUEST_NOT_FOUND`; nothing about the other property returned |
| Data at 100×: resort with 12 outlets, 3,000 room charges a day, 5 a second at dinner | Lookup on `(TenantId, PropertyId, RoomNumber)` and the in-house assignment index; one short transaction per check; the source key is a unique index probe |
| Twice / parallel: two terminals post the same check at once | The folio lock serialises them: the second finds the first's lines by source key and returns them with `200`; the unique source index is the last guard |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRoomCharge = { CheckId: string; RoomNumber: string; Surname: string; TotalMinor: bigint; Lines: { ChargeCode: string; NetMinor: bigint; Taxes: { ChargeCode: string; AmountMinor: bigint }[] }[] }

export async function PostRoomCharge(Tx: TTx, Outlet: { TenantId: string; PropertyId: string; OutletId: string; UserId: string }, C: TRoomCharge, FolioId: string) {
  const Sum = C.Lines.reduce((S, L) => S + L.NetMinor + L.Taxes.reduce((T, X) => T + X.AmountMinor, 0n), 0n)
  if (C.Lines.length < 1 || C.Lines.length > 20 || C.Lines.some((L) => L.NetMinor <= 0n || L.Taxes.some((X) => X.AmountMinor < 0n))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range" }])
  if (Sum !== C.TotalMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "total_mismatch" }])
  if (new Set(C.Lines.map((L) => L.ChargeCode)).size !== C.Lines.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "duplicate_charge_code" }])
  const [Folio] = await Tx.select({ Status: Folios.Status, NoPost: Folios.NoPost, BalanceMinor: Folios.BalanceMinor, CreditLimitMinor: Folios.CreditLimitMinor }).from(Folios)
    .where(and(eq(Folios.TenantId, Outlet.TenantId), eq(Folios.PropertyId, Outlet.PropertyId), eq(Folios.Id, FolioId))).for("update")
  if (!Folio) throw new AppError("ROOM_GUEST_NOT_FOUND", 404)
  const [Prop] = await Tx.select({ BusinessDate: Properties.BusinessDate }).from(Properties)
    .where(and(eq(Properties.TenantId, Outlet.TenantId), eq(Properties.Id, Outlet.PropertyId))).for("share")
  const Base = { TenantId: Outlet.TenantId, FolioId, BusinessDate: Prop.BusinessDate, PostedBy: Outlet.UserId, SourceType: "PosCheck" }
  const SourceOf = (Code: string) => `${Outlet.OutletId}:${C.CheckId}:${Code}`
  const Previous = await Tx.select({ Id: FolioLines.Id }).from(FolioLines)
    .where(and(eq(FolioLines.TenantId, Outlet.TenantId), eq(FolioLines.SourceType, "PosCheck"), inArray(FolioLines.SourceId, C.Lines.map((L) => SourceOf(L.ChargeCode)))))
  if (Previous.length) return { Replayed: true, LineIds: Previous.map((P) => P.Id) }
  if (Folio.Status !== "Open") throw new AppError("FOLIO_CLOSED", 409)
  if (Folio.NoPost) throw new AppError("POSTING_NOT_ALLOWED", 409)
  if (Folio.CreditLimitMinor !== null && Folio.BalanceMinor + C.TotalMinor > Folio.CreditLimitMinor) throw new AppError("CREDIT_LIMIT_EXCEEDED", 409)
  const LineIds: string[] = []
  for (const L of C.Lines) {
    const Source = { ...Base, SourceId: SourceOf(L.ChargeCode) }
    const [Parent] = await Tx.insert(FolioLines).values({ ...Source, ChargeCode: L.ChargeCode, DebitMinor: L.NetMinor }).returning({ Id: FolioLines.Id })
    LineIds.push(Parent.Id)
    if (L.Taxes.length) await Tx.insert(FolioLines).values(L.Taxes.filter((T) => T.AmountMinor > 0n).map((T) => ({ ...Source, ChargeCode: T.ChargeCode, DebitMinor: T.AmountMinor, ParentLineId: Parent.Id })))
  }
  await Tx.update(Folios).set({ BalanceMinor: sql`${Folios.BalanceMinor} + ${String(C.TotalMinor)}::bigint` }).where(and(eq(Folios.TenantId, Outlet.TenantId), eq(Folios.Id, FolioId)))
  return { Replayed: false, LineIds }
}
```

`FolioId` comes from the room-and-surname lookup plus routing, run with the same outlet scope. The replay check runs after the folio lock, so two terminals posting the same check serialise: the second sees the first's lines and returns them; the unique source index stays the last guard. A check sends one line per charge group, and each group's `SourceId` carries its code, so the `Vat` child of `FnB` and the `Vat` child of `Beverage` never collide on `(SourceType, SourceId, ChargeCode)`.

## Verify

- [ ] `[M]` Posting the same `CheckId` 5 times (sequential and parallel) yields one set of lines and one balance change.
- [ ] `[M]` A wrong surname and an unoccupied room return the same `404` body.
- [ ] `[M]` Outlet taxes posted equal the POS's lines; the PMS adds no service or VAT of its own.
- [ ] `[S]` POS `RoomCharge` tenders and PMS `PosCheck` postings match per outlet per business date.
- [ ] `[S]` The 21st failed lookup in 10 minutes returns `429`.
- [ ] `[A]` An outlet offline for 30 minutes replays its queue with no duplicates.

## Pitfalls

- **Recomputing service and VAT in the PMS on an F&B check** → guest charged taxes twice → post the POS's lines as sent.
- **Closing the POS check before the PMS confirms** → food eaten, nobody billed → close after success only.
- **Lookup by room number alone** → charges land on whoever is in the room, and anyone can read occupancy → room plus surname, same 404.
- **No source key on interface postings** → every POS retry doubles the bill → `(OutletId, CheckId)` unique.

## Related

`domains/hospitality/reservations-folio.md` · `domains/restaurants/pos-orders.md` · `domains/hospitality/night-audit.md` · `domains/hospitality/taxes-service-charge.md` · `backend/auth/service-accounts.md` · `backend/reliability/idempotency.md` · `backend/reliability/rate-limit.md`
