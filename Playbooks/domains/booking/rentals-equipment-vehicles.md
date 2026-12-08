# Equipment and vehicle rentals

- **Situation:** renting cars, cameras, tools, scooters or event gear by the hour or day: "اي عربية من الموديل ده", pick-up and return times, late return fees, security deposit (تامين), damage and mileage charges, extending a rental, a unit in maintenance, "العربية مرجعتش والعميل اللي بعده مستني".
- **Skip when:** the bookable thing is a person's time (`domains/booking/availability.md`, `domains/booking/staff-resources-skills.md`) or a unit sold or leased for months with contracts (`domains/real-estate/rent-collection.md`).
- **Decision:** every physical unit (plate or serial) is a resource guarded by the exclusion constraint on `[PickupAt, BlockedUntil)` where `BlockedUntil = ReturnDueAt + turnaround buffer`; a booking for a model is resolved to a concrete free unit at booking time and can be moved to another unit of that model before pick-up; maintenance is a blocking row in the same table. Price is quoted from dated rate rows and snapshotted; the actual return time drives late fees by one stated rule; the deposit is a separate hold or payment, never mixed into rental revenue. Rates, grace minutes, buffers, deposit amounts and fee rules are the owner's configuration; codes and names the project uses win, while the constraint, the tenant filter and integer money stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few units, daily rates, cash deposit, staff handle returns |
| Standard | Many units per model, overdue handling, card pre-authorised deposits, extensions, damage and mileage |
| Advanced | Several branches with one-way rentals, usage-based maintenance, telematics, dynamic pricing |

## Rules

### Minimum — always, never cut

- `RentalUnits (TenantId, ModelId, Identifier, Status)` unique `(TenantId, Identifier)`; `Rentals (TenantId, UnitId, CustomerId, Kind, PickupAt, ReturnDueAt, BlockedUntil, ActualPickupAt, ActualReturnAt, Status, PriceSnapshot, DepositMinor)` with `Kind` `Rental` or `Maintenance`.
- `CREATE EXTENSION btree_gist` and `EXCLUDE USING gist ("TenantId" WITH =, "UnitId" WITH =, tstzrange("PickupAt", "BlockedUntil", '[)') WITH &&) WHERE ("Status" IN ('Reserved','Out','Returned','Blocked'))`; `Returned` stays in so the turnaround buffer after a return still blocks; `23P01` is `409 UNIT_UNAVAILABLE` (default code).
- The unit and model ids from the request are loaded with `TenantId`; a foreign id is `404 UNIT_NOT_FOUND`. `PickupAt` in the future, `ReturnDueAt > PickupAt`, length within the owner's maximum, else `400 VALIDATION_FAILED` with `Details`.
- Chargeable units by one function: elapsed time rounded up to whole days (or hours) after the grace minutes, using instants, so a DST night never adds or drops an hour of billing. Integer minor units throughout (`backend/data/money.md`).
- The price snapshot holds the rate row ids, unit counts and totals; extensions and late fees use it unless the owner says current rates apply.
- Return is one conditional `UPDATE … WHERE "Status" = 'Out'`; late fees, damage lines and mileage are rows on the rental, never edits of the original total.
- Deposit: a card pre-authorisation or a cash deposit row; released or captured once after inspection; a capture larger than the deposit captures the deposit and invoices the rest as a receivable.
- ID or licence documents are checked at pick-up (`domains/egypt/national-id.md`); an expired licence blocks pick-up with `409 DOCUMENT_EXPIRED`.

### Standard — adds

- "Any unit of model X" tries free units in a stated order (least used, then id), each insert in a savepoint, like `domains/booking/staff-resources-skills.md`; none free is `409 UNIT_UNAVAILABLE`.
- Overdue: a job every 15 minutes extends `BlockedUntil` of rentals still `Out` past `ReturnDueAt` to now plus the buffer and an hour; when that hits `23P01` against the next reservation, the next reservation is moved to another unit of the model, or set `NeedsUnit` (a status outside the constraint) and the customer told, then the extension is retried. Never two customers on one unit, and a late unit's block never fails to extend.
- Extension is one `UPDATE` of `ReturnDueAt` and `BlockedUntil` on the same row (the constraint checks it), priced from the snapshot, with payment before it is confirmed.
- Pick-up and return checklists store odometer, fuel and photos; `EndKm >= StartKm` or `400 VALIDATION_FAILED`; extra distance = `EndKm − StartKm − IncludedKm` times the per-km rate, integers only.
- Pre-authorisations expire (days set by the provider); a rental longer than that re-authorises or switches to a cash deposit before expiry, from config.
- Early return refunds nothing unless the owner's rule says so; the rule is stored in the snapshot.
- Branch opening hours (local, Africa/Cairo) limit pick-up and return times.

### Advanced — adds

- One-way rentals move the unit's branch on return; availability per branch counts units expected to arrive.
- Maintenance blocks are created from usage (every N km or hours) as `Kind = 'Maintenance'` rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Out Monday 10:00, back Tuesday 10:45, daily rate, 60-minute grace | 1 day; back at 11:01 is 2 days; a test pins both |
| Unit still out 2 hours before the next customer's pick-up | Overdue job extends the block, meets `23P01`, moves the next reservation to another free unit or sets it `NeedsUnit` and tells the customer, then extends; no double assignment |
| Return odometer lower than pick-up | `400 VALIDATION_FAILED` on `EndKm`; the return is not recorded |
| Damage of 4,000.00 with a 3,000.00 deposit | Deposit captured in full; 1,000.00 invoiced as a receivable; the saved card is not charged without the customer's stored consent |
| 30-day rental, card pre-authorisation lasts 7 days | Re-authorised before expiry or replaced by a cash deposit; an expired hold is never assumed to exist |
| 24-hour rental across Egypt's DST change | Billed on elapsed hours between instants: exactly 1 day |
| Customer queries a `ModelId` or `UnitId` of another tenant | `404 UNIT_NOT_FOUND` |
| Model booking while one unit is in maintenance | The maintenance row blocks that unit; another unit is chosen |
| Data at 100×: 5,000 units, availability for a 7-day range | One query per model: units on index `(TenantId, ModelId)` with `NOT EXISTS` on overlapping rentals using the gist index; the overdue job reads `Out` rentals past due 500 at a time; no loop per unit |
| Twice / parallel: return pressed twice, or return and extend at the same moment | The second return waits on the row lock, sees `Returned` and gets `409 RENTAL_STATE_CHANGED`; an extend after the return gets the same `409`; an extend that commits first just moves `ReturnDueAt` and the return bills against it |
| Old rentals saved without a buffer overlap | The constraint migration fails; overlaps are listed and fixed with the owner before it is added |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReturnRental(TenantId: string, RentalId: string, StaffId: string, EndKm: number, Now: Date) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.select().from(Rentals)
      .where(and(eq(Rentals.Id, RentalId), eq(Rentals.TenantId, TenantId))).for("update")
    if (!Row) throw new AppError("RENTAL_NOT_FOUND", 404)
    if (Row.Status !== "Out") throw new AppError("RENTAL_STATE_CHANGED", 409)
    if (!Number.isInteger(EndKm) || EndKm < Row.StartKm || EndKm > Row.StartKm + 100_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "EndKm", Code: "out_of_range" }])
    const P = Row.PriceSnapshot
    const Agreed = ChargeableUnits(Row.PickupAt, Row.ReturnDueAt, P.UnitMs, P.GraceMs)
    const Actual = ChargeableUnits(Row.PickupAt, Now, P.UnitMs, P.GraceMs)
    const LateMinor = Actual > Agreed ? BigInt(Actual - Agreed) * BigInt(P.LateUnitMinor) : 0n
    const ExtraKm = Math.max(0, EndKm - Row.StartKm - P.IncludedKm)
    const KmMinor = BigInt(ExtraKm) * BigInt(P.PerKmMinor)
    await Tx.update(Rentals)
      .set({ Status: "Returned", ActualReturnAt: Now, EndKm, BlockedUntil: new Date(Math.min(Row.BlockedUntil.getTime(), Now.getTime() + P.BufferMs)), ReturnedBy: StaffId })
      .where(and(eq(Rentals.Id, RentalId), eq(Rentals.TenantId, TenantId), eq(Rentals.Status, "Out")))
    const Charges = [{ Kind: "LateReturn", AmountMinor: LateMinor }, { Kind: "ExtraKm", AmountMinor: KmMinor }].filter((C) => C.AmountMinor > 0n)
    if (Charges.length) await Tx.insert(RentalCharges).values(Charges.map((C) => ({ TenantId, RentalId, ...C })))
    return { LateMinor, KmMinor }
  })
}

export const ChargeableUnits = (From: Date, To: Date, UnitMs: number, GraceMs: number) =>
  Math.max(1, Math.ceil(Math.max(0, To.getTime() - From.getTime() - GraceMs) / UnitMs))
```

The row lock makes a second return wait and then see `Returned`. `BlockedUntil` moves to the real return plus the buffer but never grows, so recording a return can never fail on `23P01` (a late unit's block was already extended by the overdue job); the inspection buffer still blocks the unit (`Returned` is inside the constraint) and a unit that comes back early frees up early; deposit release or capture happens after inspection in its own step. Charges are added lines; the snapshot total is never edited.

## Verify

- [ ] `[M]` Two reservations for one unit with overlapping blocked ranges: one `409 UNIT_UNAVAILABLE`.
- [ ] `[M]` Return at 10:45 and 11:01 after a Monday 10:00 pick-up bill 1 and 2 days.
- [ ] `[M]` A unit id of another tenant returns `404`.
- [ ] `[S]` An overdue unit's next reservation is moved to another unit or flagged within one job cycle.
- [ ] `[S]` Damage above the deposit captures the deposit once and creates one receivable.
- [ ] `[A]` A one-way return makes the unit bookable at the new branch only.

## Pitfalls

- **Availability counted per model only** → two customers get the one free car → concrete units under the constraint.
- **Range ending at `ReturnDueAt`** → no time to clean or inspect → buffer in `BlockedUntil`.
- **Days from calendar dates** → DST and midnight surprises → elapsed instants with one rounding rule.
- **Deposit added to revenue** → refunds and VAT reports wrong → its own hold and rows.

## Related

`domains/booking/double-booking.md` · `domains/booking/staff-resources-skills.md` · `domains/booking/cancellations.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `backend/data/money.md` · `domains/logistics/fleet-drivers.md`
