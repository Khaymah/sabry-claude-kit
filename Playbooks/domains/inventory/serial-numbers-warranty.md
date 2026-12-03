# Serial numbers and warranty

- **Situation:** electronics, phones, appliances or machines tracked one by one ("السيريال", "IMEI", "رقم الماكينة"), scanning serials when receiving and selling, "which customer has this serial?", warranty period from the sale date ("ضمان سنة"), warranty claims and repairs, replacement units, a serial sold twice or received twice.
- **Skip when:** goods tracked by lot and expiry only (`domains/inventory/batches-expiry.md`); serials kept only as free text on an invoice with no stock or warranty logic.
- **Decision:** each serialised unit is one `SerialUnits` row unique per `(TenantId, VariantId, NormalisedSerial)` with a status (`InStock → Reserved → Sold → Returned`, plus `InRepair`, `Scrapped`) and a current branch, moved only by guarded updates in the same transaction as the stock movement that names it; every document line for a serialised item lists exactly as many serials as its quantity. Warranty end is computed once at delivery from the warranty months snapshotted on the order line and stored on the unit. Warranty length and claim rules come from the owner, per product.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Serials captured at sale, lookup by serial, warranty end on the unit |
| Standard | Serials from receiving to sale, transfers and returns by serial, warranty claims, replacements |
| Advanced | Imports of thousands of serials per shipment, public warranty check, repair workflow with parts, IMEI blacklist checks |

## Rules

### Minimum — always, never cut

- Serial normalised at the edge (trimmed, upper-case, spaces and dashes removed), 4–64 characters of `[A-Z0-9]`; IMEI fields must be 15 digits passing the Luhn check → else `400 VALIDATION_FAILED` with `Details` code `serial_invalid` naming the serial's field.
- Unique `(TenantId, VariantId, NormalisedSerial)`; receiving an existing serial → `409 SERIAL_EXISTS`.
- A line of quantity `n` for a serialised variant carries exactly `n` distinct serials (at most 1,000 per line) → else `400 VALIDATION_FAILED` with `Details` code `serial_count_mismatch`.
- Selling a serial is `UPDATE "SerialUnits" SET "Status" = 'Sold', "OrderLineId" = $l WHERE "TenantId" = $t AND "VariantId" = $v AND "NormalisedSerial" IN (…) AND "Status" = 'InStock' AND "BranchId" = $b RETURNING`; fewer rows than serials → `409 SERIAL_NOT_AVAILABLE` naming the missing ones, whole sale rolled back.
- Serial lookups by staff are scoped by `TenantId`; a serial of another tenant is `404`, the same as an unknown one.

### Standard — adds

- Serials are captured on the GRN line (`domains/inventory/purchase-orders-receiving.md`), transfer lines and return lines; each status change writes `SerialEvents(SerialUnitId, Kind, ReferenceType, ReferenceId, BranchId, At)` for the unit's history.
- Nightly check: `StockLevels.Quantity` equals the count of `InStock` and `Reserved` units per `(Branch, Variant)` for serialised variants; a difference alerts, never auto-fixes.
- A customer return accepts only serials sold on that order (`OrderLineId` matches) → else `409 SERIAL_NOT_ON_ORDER`; the unit goes to `Returned` until inspection (`domains/logistics/reverse-logistics.md`).
- Warranty: order line stores `WarrantyMonths` from the product at sale; at delivery the unit gets `WarrantyEndsOn` = delivery date in `Africa/Cairo` + months, clamped to the month's last day (31 Jan + 1 month = 28/29 Feb).
- A claim is a `WarrantyClaims` row per unit with its own status; only one open claim per unit (partial unique index `WHERE "Status" IN ('Open', 'InRepair')`).
- A replacement unit inherits the remaining warranty of the original (owner may choose a fresh period); the original goes to `Scrapped` or `InRepair` stock, with both linked.

### Advanced — adds

- Bulk receive of thousands of serials from a file: `INSERT … ON CONFLICT DO NOTHING RETURNING`; the duplicates are reported back, the rest either all commit or none per the owner's rule (`backend/files/idempotent-imports.md`).
- Public warranty check returns only product name and warranty end for a serial plus order number or phone, rate-limited per IP; never the customer's name or address.
- Repair jobs consume spare parts through the stock ledger and record technician and parts per claim.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two cashiers scan the same serial at the same second | Guarded update `WHERE "Status" = 'InStock'`: one sale succeeds, the other `409 SERIAL_NOT_AVAILABLE` |
| Serial in branch A sold from branch B's register | `409 SERIAL_NOT_AVAILABLE` (branch in the guard); transfer it first |
| Same serial on two lines of one GRN, or already in stock | `400 VALIDATION_FAILED` (`serial_count_mismatch`) for in-request duplicates; `409 SERIAL_EXISTS` for existing ones |
| The same serial string on two different products | Allowed: uniqueness is per variant |
| Line quantity 3 with 2 serials | `400 VALIDATION_FAILED` (`serial_count_mismatch`) |
| IMEI `35-209900-176148-1` | Normalised to 15 digits, Luhn-checked, accepted; a wrong check digit → `400 VALIDATION_FAILED` (`serial_invalid`) |
| Return of a serial bought on another order or at another store | `409 SERIAL_NOT_ON_ORDER`; another tenant's serial → `404` |
| Delivered 31 January, 1-month warranty | `WarrantyEndsOn` 28 February (29 in a leap year) |
| Delivered 23:30 Cairo on the last day of the month | Cairo date of delivery is the start, not the UTC date |
| Script hits the public warranty check with sequential serials | Needs serial plus order number or phone; rate-limited → `429`; no personal data in any answer |
| Data at 100× (5M serial units, 3,000 serials in one shipment) | Lookups on the unique index; sale of many serials in one `UPDATE … IN (…)` via `inArray`; bulk receive as one batched insert, not 3,000 round trips |
| Twice / parallel: a sale with serials retried after a timeout | Idempotency key returns the first sale; the units are already `Sold` to that `OrderLineId`, nothing changes |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function NormaliseSerial(Raw: string, IsImei: boolean) {
  const S = Raw.trim().toUpperCase().replace(/[\s-]/g, "")
  if (!/^[A-Z0-9]{4,64}$/.test(S)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Serials", Code: "serial_invalid" }])
  if (IsImei && (!/^\d{15}$/.test(S) || !LuhnOk(S))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Serials", Code: "serial_invalid" }])
  return S
}

function LuhnOk(Digits: string) {
  let Sum = 0
  for (let I = 0; I < Digits.length; I++) {
    let D = Number(Digits[Digits.length - 1 - I])
    if (I % 2 === 1) { D *= 2; if (D > 9) D -= 9 }
    Sum += D
  }
  return Sum % 10 === 0
}

export async function SellSerials(Tx: Tx, Ctx: { TenantId: string; BranchId: string }, Line: { Id: string; VariantId: string; Quantity: number; IsImei: boolean }, RawSerials: string[]) {
  if (RawSerials.length > 1_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Serials", Code: "serial_count_mismatch", Params: { Expected: Line.Quantity } }])
  const Serials = [...new Set(RawSerials.map((R) => NormaliseSerial(R, Line.IsImei)))]
  if (Serials.length !== Line.Quantity || RawSerials.length !== Line.Quantity) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Serials", Code: "serial_count_mismatch", Params: { Expected: Line.Quantity } }])
  const Sold = await Tx.update(SerialUnits)
    .set({ Status: "Sold", OrderLineId: Line.Id })
    .where(and(eq(SerialUnits.TenantId, Ctx.TenantId), eq(SerialUnits.VariantId, Line.VariantId), eq(SerialUnits.BranchId, Ctx.BranchId),
      eq(SerialUnits.Status, "InStock"), inArray(SerialUnits.NormalisedSerial, Serials)))
    .returning({ Id: SerialUnits.Id, Serial: SerialUnits.NormalisedSerial })
  if (Sold.length !== Serials.length) {
    const Got = new Set(Sold.map((S) => S.Serial))
    throw new AppError("SERIAL_NOT_AVAILABLE", 409, { Serials: Serials.filter((S) => !Got.has(S)) })
  }
  await Tx.insert(SerialEvents).values(Sold.map((S) => ({ TenantId: Ctx.TenantId, SerialUnitId: S.Id, Kind: "Sold", ReferenceType: "OrderLine", ReferenceId: Line.Id, BranchId: Ctx.BranchId })))
}
```

`SellSerials` runs in the order transaction next to the stock movement for the same line, so a failure rolls back the quantity too. `BranchId` comes from the session's register, never the body.

Other stacks: same guarded multi-row update; with an ORM lacking `RETURNING`, compare the affected-row count and re-query only on failure.

## Verify

- [ ] `[M]` Two parallel sales of one serial: one succeeds, one 409.
- [ ] `[M]` A wrong IMEI check digit is rejected with 400.
- [ ] `[S]` Stock quantity equals in-stock serial count per branch after a mixed test.
- [ ] `[S]` Warranty from a 31 January delivery ends on the last day of February.
- [ ] `[A]` Importing 3,000 serials with 5 duplicates reports exactly those 5.

## Pitfalls

- **Serials as a comma-separated text on the invoice** → no history, no double-sale guard → one row per unit.
- **Check status in JS then update** → the same phone sold twice → status in the `WHERE`.
- **Warranty computed from the order's UTC timestamp** → a day off at month end → Cairo delivery date, stored once.
- **Public lookup by serial alone, showing the buyer** → personal data leak → serial plus proof, product and date only.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/logistics/reverse-logistics.md` · `domains/commerce/returns.md` · `backend/reliability/rate-limit.md` · `backend/files/idempotent-imports.md`
