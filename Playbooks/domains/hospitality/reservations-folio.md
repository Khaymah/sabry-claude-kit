# Hotel reservations and guest folios

- **Situation:** creating, changing and cancelling hotel reservations, confirmation numbers, deposits before arrival, the guest bill (فاتورة النزيل / folio), posting room, restaurant and laundry charges, "company pays the room, guest pays extras", moving a charge to another window, correcting a wrong charge, "الحساب مش مظبوط", direct bill to a company at check-out.
- **Skip when:** a PMS owns reservations and billing and we only read them. Inventory and nightly prices: `domains/hospitality/room-inventory-rates.md`; charges from outlets: `domains/hospitality/room-charge-pos.md`; nightly room posting: `domains/hospitality/night-audit.md`.
- **Decision:** a reservation is one room for `[Arrival, Departure)` created in one transaction that takes the room nights, snapshots each night's price, opens folio window 1 and takes its number last; a folio is an append-only list of `FolioLines` (a charge is a debit, a payment a credit, one side per line), every posting locks the folio row and moves a cached `BalanceMinor` in the same transaction, and a wrong line is corrected only by a reversing line dated on the current business date. Window numbers, charge codes, statuses and error codes the owner or project already uses win; append-only lines, the tenant filter and integer amounts are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small hotel, one folio per reservation, cash or card at check-out |
| Standard | Company and agent billing, deposits, several windows, direct bill (city ledger), tax invoices |
| Advanced | Several properties, multi-currency payments, posting summaries to the general ledger, very long stays |

## Rules

### Minimum — always, never cut

- `Reservations (TenantId, PropertyId, Number, Status, RoomTypeId, RatePlanId, Arrival, Departure, Adults, Children, Source, ConnectionId, ExternalId, GroupBlockId, PolicySnapshot, Version)`. One row per room; a booking of three rooms is three reservations sharing a `BookingId`.
- Statuses: `Confirmed → CheckedIn → CheckedOut`, `Confirmed → Cancelled | NoShow`, each a guarded `UPDATE … WHERE "Status" = $from` (`backend/workflows/state-machines.md`); `Tentative` only for groups and options with an `OptionUntil`.
- Create in one transaction: read rates and restrictions, `TakeRoomNights`, insert the reservation, its `ReservationNights` and an open folio, then `NextNumber(Tx, TenantId, "Reservation", Year)` last (`backend/data/ids-and-numbers.md`). The cancellation policy is copied into `PolicySnapshot` (`domains/booking/cancellations.md`).
- Direct create requests carry an `Idempotency-Key` (`backend/reliability/idempotency.md`); channel imports are unique on `(TenantId, ConnectionId, ExternalId)`.
- `FolioLines (TenantId, FolioId, ChargeCode, BusinessDate, DebitMinor, CreditMinor, ParentLineId, ReversesLineId, SourceType, SourceId, Memo, PostedBy, PostedAt)` with `CHECK` one side `> 0`, the other `= 0`, and a partial unique index on `(TenantId, ReversesLineId)`; amounts in piasters (`backend/data/money.md`). The app role has no `UPDATE`/`DELETE` on it.
- `BusinessDate` on a line is the property's business date read in the posting transaction, never the server's calendar date: a minibar charge at 01:00 before night audit belongs to the closing day.
- A posting locks `Folios` `FOR UPDATE`, rejects a closed folio (`409 FOLIO_CLOSED`), inserts the lines and sets `"BalanceMinor" = "BalanceMinor" + Debit − Credit` in the same transaction.
- Every posting with an outside source (night audit night, POS check, gateway payment id) sets `SourceType` + `SourceId`; a unique partial index on `(TenantId, SourceType, SourceId, ChargeCode)` makes a repeat a no-op.
- Reservation and folio reads filter `TenantId` and the user's properties; another tenant's id → `404 RESERVATION_NOT_FOUND` / `404 FOLIO_NOT_FOUND`.

### Standard — adds

- Windows 1–8 per reservation, each with a payer (`Guest`, `Company`, `Agent`). Routing rules `(ReservationId, ChargeGroup, TargetWindow)` choose the window at posting time: room and tax to the company, extras to the guest.
- Transfer between windows = a reversing line on the source plus a new line on the target in one transaction, both folios locked in id order; never an edit of `FolioId`.
- Service charge and taxes are child lines of the charge (`ParentLineId`) with their own charge codes (`domains/hospitality/taxes-service-charge.md`); reversing a charge reverses its children in the same statement.
- Allowances and reversals need the `FolioAdjust` permission and a reason; above the owner's threshold a second approver (`backend/workflows/approvals.md`), audited (`backend/data/audit-log.md`).
- Deposits before arrival are credit lines on the reservation's folio (a liability for the accountant), refunded through `domains/billing/refunds.md` when the policy allows.
- Date changes in one transaction: release removed nights, take added nights, write new night rows, bump `Version`; a stale `Version` → `409 EDIT_CONFLICT`.
- Direct bill (city ledger): at check-out a credit line `CityLedger` closes the window and an open receivable is created for the company in the same transaction (`domains/accounting/accounts-receivable.md`), only for accounts with direct-bill approval.
- The tax invoice or e-receipt is issued from the folio at check-out (`domains/billing/vat-egypt.md`, `domains/accounting/e-receipt-egypt.md`); after it, corrections are credit notes, not folio reversals.

### Advanced — adds

- Payments in USD/EUR keep `OriginalMinor`, `OriginalCurrency` and the rate beside the folio-currency amount (`domains/accounting/multi-currency.md`). Whether foreign guests must pay in foreign currency is a dated property rule confirmed by the owner's accountant, never hard-coded.
- Night audit posts one journal entry per business date per charge code to the ledger (`domains/accounting/journal-entries.md`), never one per folio line.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two cashiers post to the same folio in the same second | Both lines inserted; the folio row lock serialises them; `BalanceMinor` equals the sum of lines |
| Wrong 450.00 laundry charge from yesterday | Reversing line (credit 450.00) dated today's business date with `ReversesLineId`; yesterday's revenue report stays as it was |
| The same line reversed twice in parallel | Folio lock serialises them; unique `(TenantId, ReversesLineId)`: one reversal; the other → `409 FOLIO_LINE_ALREADY_REVERSED` |
| Charge posted to a checked-out, closed folio | `409 FOLIO_CLOSED`; late charges follow `domains/hospitality/room-charge-pos.md` |
| Negative charge typed to "fix" a bill, or an amount with 16 digits | `400 VALIDATION_FAILED`: postings are positive integers in range; corrections are reversals |
| Gateway confirms the same deposit twice | `SourceType = 'Payment'`, `SourceId = provider id` is unique: one credit line, balance moved once |
| Guest extends by 2 nights and one is sold out | `409 ROOM_TYPE_SOLD_OUT`; reservation, nights and folio unchanged |
| Guest leaves a day early | Last night released by a relative decrement; the early-departure fee comes from `PolicySnapshot`, posted as a charge |
| Staff opens another tenant's reservation, or a property outside their scope | `404 RESERVATION_NOT_FOUND`; nothing about the folio returned |
| Data at 100×: 500-room hotel, 3,000-line folio of a long-stay guest | Balance from `BalanceMinor`; lines paginated by keyset on `(PostedAt, Id)`, 100 per page, on index `(TenantId, FolioId, PostedAt, Id)` |
| Twice / parallel: "create" retried after a timeout | The `Idempotency-Key` returns the first reservation; no second set of nights taken |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TPosting = { ChargeCode: string; DebitMinor: bigint; CreditMinor: bigint; ParentLineId?: string; ReversesLineId?: string; Memo?: string }

export async function LockOpenFolio(Tx: TTx, TenantId: string, FolioId: string) {
  const [Folio] = await Tx.select({ Id: Folios.Id, PropertyId: Folios.PropertyId, Status: Folios.Status }).from(Folios)
    .where(and(eq(Folios.TenantId, TenantId), eq(Folios.Id, FolioId))).for("update")
  if (!Folio) throw new AppError("FOLIO_NOT_FOUND", 404)
  if (Folio.Status !== "Open") throw new AppError("FOLIO_CLOSED", 409)
  const [Prop] = await Tx.select({ BusinessDate: Properties.BusinessDate }).from(Properties)
    .where(and(eq(Properties.TenantId, TenantId), eq(Properties.Id, Folio.PropertyId))).for("share")
  return { ...Folio, BusinessDate: Prop.BusinessDate }
}

export async function PostLines(Tx: TTx, TenantId: string, FolioId: string, UserId: string, Lines: TPosting[], Source?: { Type: string; Id: string }) {
  const Folio = await LockOpenFolio(Tx, TenantId, FolioId)
  const Inserted = await Tx.insert(FolioLines).values(Lines.map((L) => ({
    ...L, TenantId, FolioId, BusinessDate: Folio.BusinessDate, PostedBy: UserId, SourceType: Source?.Type, SourceId: Source?.Id,
  }))).onConflictDoNothing().returning({ DebitMinor: FolioLines.DebitMinor, CreditMinor: FolioLines.CreditMinor })
  const Delta = Inserted.reduce((S, L) => S + L.DebitMinor - L.CreditMinor, 0n)
  if (Delta !== 0n) await Tx.update(Folios).set({ BalanceMinor: sql`${Folios.BalanceMinor} + ${String(Delta)}::bigint` })
    .where(and(eq(Folios.TenantId, TenantId), eq(Folios.Id, FolioId)))
  return Inserted.length
}

export async function ReverseLine(Tx: TTx, TenantId: string, FolioId: string, LineId: string, UserId: string, Reason: string) {
  await LockOpenFolio(Tx, TenantId, FolioId)
  const Originals = await Tx.select().from(FolioLines).where(and(eq(FolioLines.TenantId, TenantId), eq(FolioLines.FolioId, FolioId),
    or(eq(FolioLines.Id, LineId), eq(FolioLines.ParentLineId, LineId)), isNull(FolioLines.ReversesLineId)))
  if (!Originals.some((L) => L.Id === LineId)) throw new AppError("FOLIO_LINE_NOT_FOUND", 404)
  const Posted = await PostLines(Tx, TenantId, FolioId, UserId, Originals.map((L) => ({
    ChargeCode: L.ChargeCode, DebitMinor: L.CreditMinor, CreditMinor: L.DebitMinor, ReversesLineId: L.Id, Memo: Reason,
  })))
  if (Posted !== Originals.length) throw new AppError("FOLIO_LINE_ALREADY_REVERSED", 409)
}
```

`ON CONFLICT DO NOTHING` without a target covers both partial unique indexes: a repeated source posting returns 0 rows, and a reversal that lost the race returns fewer rows than asked, which throws and rolls the transaction back. The property row is share-locked so night audit cannot roll the business date between reading it and committing the line.

Other stacks: any ORM works if the line table is insert-only for the app role and the balance moves by a relative update in the same transaction.

## Verify

- [ ] `[M]` `UPDATE "FolioLines"` and `DELETE` fail for the app role.
- [ ] `[M]` After 100 parallel postings to one folio, `BalanceMinor` equals `SUM(DebitMinor) − SUM(CreditMinor)`.
- [ ] `[M]` A charge posted at 01:00 before night audit carries the previous business date.
- [ ] `[S]` Reversing a room charge also reverses its service and VAT child lines; reversing it again → 409.
- [ ] `[S]` A window transfer leaves the reservation's total across windows unchanged.
- [ ] `[A]` The daily ledger entry per charge code equals the folio lines of that business date.

## Pitfalls

- **Editing or deleting a folio line to fix a mistake** → closed-day reports and the guest's printed bill disagree → reversing line.
- **Balance computed in JS from a read, then written** → lost postings under parallel cashiers → locked folio and relative update.
- **Calendar date on postings** → after-midnight bar charges land on the wrong revenue day → property business date.
- **One folio for room and extras when a company pays** → the company invoice shows the guest's minibar → windows and routing.

## Related

`domains/hospitality/room-inventory-rates.md` · `domains/hospitality/night-audit.md` · `domains/hospitality/check-in-check-out.md` · `domains/accounting/journal-entries.md` · `domains/booking/cancellations.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
