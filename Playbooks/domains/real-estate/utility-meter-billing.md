# Utility meter billing

- **Situation:** a compound, mall or building bills units for metered utilities through sub-meters (عدادات فرعية): electricity, water, gas or chilled water; monthly readings by a reader or an import, meter roll-over, CT multipliers, tiered tariffs (الشرائح) that change by decree, estimated readings, meter replacement, move-out final readings, main-meter vs sub-meter losses; "العداد لف", "الفاتورة جت عشر اضعاف", "قراية تقديرية".
- **Skip when:** units have the utility company's own meters or prepaid cards and the developer bills nothing; selling prepaid tokens through the utility's vending system only needs sales records.
- **Decision:** readings are integer rows per meter (thousandths of a unit, with the meter's digit count and multiplier on the meter), consumption is computed between two valid readings with an explicit roll-over rule, and every bill is priced from the dated tariff row in force for its days with the tariff's own tier mode (incremental or whole-consumption-at-tier); an estimated bill is corrected by the next actual reading through cumulative billing (actual consumption since the last actual minus what was billed since), and a reading far outside the meter's history is held for review instead of billed. Tariff values, tier modes, estimation limits and codes the owner states win over these defaults; integer units and money, dated tariffs and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One building, monthly manual readings, one flat rate |
| Standard | Many meters, imports, tiered dated tariffs, estimates, move-outs, meter replacement, review of suspect readings |
| Advanced | Automatic meter reading feeds, main-meter loss reconciliation, several utilities and tariffs per unit type |

## Rules

### Minimum — always, never cut

- `Meters (TenantId, UnitId, Kind, SerialNo, Digits, Multiplier, InstalledAt, RemovedAt, Status)`, unique `(TenantId, Kind, SerialNo)`; one active meter per unit and kind (partial unique index).
- `MeterReadings (TenantId, MeterId, ReadDate date, ValueMilli bigint, Source, Status, PhotoId, ReaderId null)` (`ReaderId` is the field reader of `domains/utilities/meter-readings-tariffs.md`), unique `(TenantId, MeterId, ReadDate)`; `Source` in `Manual`, `Import`, `Feed`, `Estimated`; `Status` in `Valid`, `Suspect`, `Rejected`. A second reading for the same meter and day is `409 READING_EXISTS`.
- Consumption = `(Current − Previous) × Multiplier` in thousandths. When `Current < Previous`, it is a roll-over only if `10^Digits × 1000 − Previous + Current` is plausible (below 2× the meter's largest past consumption); otherwise `409 READING_DECREASED` and nothing is billed.
- `UtilityTariffs (TenantId, Kind, TariffClass, ValidFrom, ValidTo, TierMode, FixedChargeMinor)` with `TariffTiers (TariffId, UpToUnits, RateMinorPerUnit)`, non-overlapping by date per `(TenantId, Kind, TariffClass)` (`TariffClass` defaults to `Residential` for a compound with one class) (`backend/data/effective-dating.md`); values are entered from the official decree or the owner's contract and confirmed with the owner's accountant, never constants in code. Whether reselling a utility is allowed and at what price is confirmed with the owner's lawyer.
- Bills `UtilityBills (TenantId, MeterId, PayerPartyId, PeriodStart, PeriodEnd, FromReadingId, ToReadingId, ConsumptionMilli, AmountMinor, IsEstimated, Status)`, unique `(TenantId, MeterId, PeriodStart)`; amounts integer piasters, rounded once per bill.
- Every read and write filters `TenantId`; occupants see only their own units' meters and bills.

### Standard — adds

- Tier modes: `Incremental` prices each block at its own rate; `WholeAtTier` prices all consumption at the rate of the tier it falls in (some residential tariffs work this way). The mode is on the tariff row.
- Tier limits are per month; a period of other length scales them by days ÷ 30 (or by days in the month, the owner's rule), in integers.
- A tariff change inside a period splits consumption by days between the two tariff rows (no reading exists on the change date), each part priced with its own tiers scaled to its days; the remainder piaster goes to the later part.
- Estimated reading when none is available: average daily consumption of the last three actual periods × days, saved as an `Estimated` reading; at most two estimates in a row, then the meter is listed for a mandatory visit.
- The next actual reading bills cumulatively: consumption since the last actual reading minus what estimated bills already charged since then; a negative result is a credit, never a negative consumption.
- A reading whose consumption is above 3× the meter's average (owner's factor), or zero on an occupied unit for two periods, is `Suspect`; the bill waits for review.
- Meter replacement mid-period: the old meter's final reading and the new meter's initial reading are recorded; the bill sums both segments.
- Move-out: a final reading on the termination date closes the occupant's last bill (`domains/real-estate/rent-collection.md`); without one the final bill is estimated and marked.
- Imports of reading files are idempotent per file and row (`backend/files/idempotent-imports.md`).

### Advanced — adds

- Main-meter reconciliation: main consumption minus the sum of sub-meters and common-area meters is the loss; its cost goes to the service-charge budget (`domains/real-estate/service-charges-owners.md`), and a loss above the owner's threshold alerts.
- Automatic reading feeds write readings with the device timestamp; manual readings for the same day are refused.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5-digit meter: previous 99,950, current 30 | Roll-over: consumption 80 units |
| Previous 12,500, current 12,300 on a meter that never used 99,800 units | `409 READING_DECREASED`; held, not billed |
| CT multiplier 40, dial advance 125 | 5,000 kWh |
| 160 kWh, `Incremental` tiers 0–50 at 0.68, 51–100 at 0.78, 101–200 at 0.95 (illustrative) | 34.00 + 39.00 + 57.00 = 130.00 |
| 700 kWh, `WholeAtTier`, over 650 at 1.45 (illustrative) | All 700 at 1.45 = 1,015.00 |
| 45-day period with monthly tiers | Tier limits × 45 ÷ 30 (50 becomes 75) before pricing |
| Tariff changes on the 16th of a 30-day period with 300 kWh | 150 kWh on each tariff, each with tiers scaled to 15 days |
| Two estimated months of 300 each, then an actual showing 450 used over the three months | Third bill charges −150 as a credit, never a negative consumption row |
| Reading 4× the average | `Suspect`; bill waits for review |
| Occupant opens another unit's bill | `404 BILL_NOT_FOUND` |
| Data at 100×: 60,000 meters read monthly | Readings imported in batches of 5,000 rows per statement; bills generated page by page with `INSERT … SELECT … ON CONFLICT DO NOTHING`; last valid reading per meter on index `(MeterId, ReadDate DESC) WHERE "Status" = 'Valid'` |
| Twice / parallel: the same reading file imported twice, or the bill job run twice | Unique `(TenantId, MeterId, ReadDate)` and `(TenantId, MeterId, PeriodStart)` with `ON CONFLICT DO NOTHING`: no duplicate reading or bill |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTier = { UpToUnits: bigint | null; RateMinorPerUnit: bigint }

export function Consumption(PrevMilli: bigint, CurrMilli: bigint, Digits: number, Multiplier: bigint, MaxPastMilli: bigint) {
  if (CurrMilli >= PrevMilli) return (CurrMilli - PrevMilli) * Multiplier
  const Rolled = 10n ** BigInt(Digits) * 1000n - PrevMilli + CurrMilli
  if (Rolled * Multiplier > MaxPastMilli * 2n) throw new AppError("READING_DECREASED", 409)
  return Rolled * Multiplier
}

export function TieredAmount(UnitsMilli: bigint, Tiers: TTier[], Mode: "Incremental" | "WholeAtTier", Days: bigint, MonthDays: bigint) {
  const Scaled = Tiers.map((T) => ({ ...T, Limit: T.UpToUnits === null ? null : (T.UpToUnits * 1000n * Days) / MonthDays }))
  if (Mode === "WholeAtTier") {
    const Tier = Scaled.find((T) => T.Limit === null || UnitsMilli <= T.Limit) ?? Scaled[Scaled.length - 1]
    return (UnitsMilli * Tier.RateMinorPerUnit + 500n) / 1000n
  }
  let Sum = 0n
  let From = 0n
  for (const T of Scaled) {
    const To = T.Limit === null || T.Limit > UnitsMilli ? UnitsMilli : T.Limit
    if (To > From) Sum += (To - From) * T.RateMinorPerUnit
    From = To
    if (From >= UnitsMilli) break
  }
  return (Sum + 500n) / 1000n
}
```

Tiers are ordered by `UpToUnits` with the last one open (`null`); `Days` and `MonthDays` are 30 and 30 for a normal month. Rounding happens once on the bill line, after summing all blocks in thousandths. The tier rates in the edge rows are illustrative only.

## Verify

- [ ] `[M]` A reading below the previous one is never billed without the roll-over check passing.
- [ ] `[M]` Bills for a meter never overlap in dates.
- [ ] `[S]` 160 kWh incremental and 700 kWh whole-at-tier match the edge rows to the piaster.
- [ ] `[S]` Two estimates followed by an actual leave cumulative billed consumption equal to the actual.
- [ ] `[A]` Main-meter loss equals main consumption minus all sub-meters for the period.

## Pitfalls

- **Pricing all tariffs incrementally** → whole-at-tier tariffs under-billed → tier mode on the tariff row.
- **Estimate replaced by the actual in place** → paid estimated bills no longer match → cumulative correction on the next bill.
- **Readings as `numeric` with decimals typed freely** → roll-over and multiplier math drift → thousandths as `bigint`.

## Related

`backend/data/effective-dating.md` · `domains/real-estate/rent-collection.md` · `domains/real-estate/service-charges-owners.md` · `backend/files/idempotent-imports.md` · `backend/data/units-of-measure.md` · `backend/data/money.md`