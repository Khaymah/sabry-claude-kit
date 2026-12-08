# Equipment hours

- **Situation:** construction equipment on site, owned or hired (معدات مملوكة / مؤجرة): daily hours per machine from the hour meter (عداد الساعات), working vs idle vs breakdown, hire billing by hour, day or month with minimum hours, the supplier's monthly invoice vs our log, fuel issued per machine, charging owned equipment to projects; "الحفار اشتغل ٢٠ ساعة في يوم", "فاتورة المورد اكتر من اليومية".
- **Skip when:** we rent equipment **out** to customers by the day (`domains/booking/rentals-equipment-vehicles.md`), or equipment cost is a fixed monthly line nobody checks against hours.
- **Decision:** each machine gets at most one approved log per site and work date, holding integer minutes (working, idle, breakdown) and hour-meter readings in tenths of an hour; the database keeps a machine's minutes across sites within 1,440 per day and its meter readings non-decreasing, both checked under a lock on the equipment row; hire billing is computed from approved logs and dated rate rows by one stated rule (minimum hours apply only to hours the machine was available), and the supplier's invoice is matched against it, never typed over it. Rates, minimums, tolerances and codes the owner or the hire agreement states win over these defaults; integer units, the tenant filter and the per-day limits are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few machines, daily hours typed by the site, monthly totals |
| Standard | Hired equipment with minimums, invoice matching, owned-equipment charging to projects, fuel |
| Advanced | Telematics or GPS hour feeds, fleets across many sites, fuel anomaly detection, maintenance by meter |

## Rules

### Minimum — always, never cut

- `Equipment (TenantId, Code, Kind, Ownership, SupplierId, HasHourMeter, Version)`, unique `(TenantId, Code)`; `Ownership` in `Owned`, `Hired`.
- `EquipmentDailyLogs (Id, TenantId, EquipmentId, WorkDate date, SiteId, ProjectId, CostCode, OperatorId, MeterStartTenths, MeterEndTenths, WorkingMinutes, IdleMinutes, BreakdownMinutes, BreakdownCause, Status, Version)`, unique `(TenantId, EquipmentId, WorkDate, SiteId) WHERE "Status" <> 'Reversed'`; client-generated `Id` for offline entry.
- Minutes are integers 0–1,440 each; per machine and `WorkDate`, the sum of working + idle + breakdown over all sites ≤ 1,440, checked with the `Equipment` row locked; above it → `409 EQUIPMENT_DAY_EXCEEDED`.
- Meter readings are integer tenths of an hour; `MeterEndTenths ≥ MeterStartTenths`, and `MeterStartTenths` ≥ the previous log's end for that machine unless a `MeterResets` row (meter replaced) sits between them; otherwise `409 METER_DECREASED`.
- `WorkDate` is the local date in `Africa/Cairo`; a night shift crossing midnight is two logs (`domains/hr/attendance-shifts.md` for the operator's hours).
- Logs are `Draft → Approved → Reversed`; approved logs are immutable (`409 LOG_LOCKED`): a correction moves the log `Approved → Reversed` with a reason (guarded update) and enters a new log for the same day, which the partial unique key allows; reversed logs count nowhere. Every read and write filters `TenantId` and the user's sites.

### Standard — adds

- Meter vs log: when the meter delta and the logged working minutes differ by more than the tolerance (default 30 minutes), the log is saved with `Flag = 'MeterMismatch'` for the site manager; it is not silently corrected.
- `HireAgreements (EquipmentId, SupplierId, OnHireDate, OffHireDate, Basis, IncludesOperator, IncludesFuel)` and dated `HireRates (AgreementId, ValidFrom, RateMinor, MinMinutesPerDay)` (`backend/data/effective-dating.md`); a log outside `[OnHireDate, OffHireDate]` → `409 EQUIPMENT_OFF_HIRE`.
- Billable minutes per day = `max(Working, MinMinutesPerDay − SupplierBreakdown)`, never below `Working`; breakdown caused by us or idle time ordered by us stays billable. Amount = minutes × hourly rate ÷ 60, half-up per day, rate as of `WorkDate`.
- Monthly hire statement per agreement from approved logs; the supplier's bill is matched against it (`domains/accounting/accounts-payable.md`), differences shown per day; approving the bill above our figure needs a reason.
- Owned equipment: dated internal hourly cost rates; a monthly job posts one allocation entry per project and cost code (debit project cost, credit `EquipmentCostRecovery`), unique per month (`domains/construction/project-costing-budget-actual.md`).
- Fuel issues `FuelIssues (EquipmentId, IssuedAt, Millilitres, TankId)` through the stock ledger; litres per working hour above the machine's norm by the owner's threshold is flagged.

### Advanced — adds

- Telematics feeds write meter readings with the device time; site logs are reconciled against them, and the feed's readings win for meter-based maintenance.
- Preventive maintenance by meter (every 250 h) raises work orders (`domains/real-estate/facility-work-orders.md` for the work-order model).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Meter 1,250.4 → 1,259.9 (9.5 h), working logged 8 h | Saved with `MeterMismatch` (90 minutes > 30); manager reviews |
| Start reading 1,240.0 after yesterday ended at 1,259.9, no reset row | `409 METER_DECREASED` |
| Excavator 5 h on site A and 4 h on site B the same day | Two logs, 540 minutes in total; accepted |
| 20 h on site A then 6 h on site B for the same date | Second log `409 EQUIPMENT_DAY_EXCEEDED` |
| Hired with 8 h minimum: worked 5 h, idle 3 h on our orders | Billed 8 h |
| Hired with 8 h minimum: worked 5 h, 3 h supplier breakdown | Billed 5 h (`max(5, 8 − 3)`) |
| Hourly rate changes on the 16th | Days 1–15 at the old row, 16 onward at the new one |
| Log dated after the off-hire date | `409 EQUIPMENT_OFF_HIRE` |
| Supplier bills 260 h, approved logs give 248 h | Statement shows 12 h difference by day; the bill is approved at 248 h unless a reason is recorded |
| 180 litres for 6 working hours, norm 20 L/h, threshold 25% | 50% above norm: flagged for review |
| Foreman of another site, or another tenant's equipment id | `404 EQUIPMENT_NOT_FOUND` |
| Data at 100×: 1,500 machines × 365 days = 550,000 logs a year | Statements by one grouped query on index `(TenantId, EquipmentId, WorkDate)`; flagged logs by partial index `WHERE "Flag" IS NOT NULL` |
| Twice / parallel: two logs for one machine and date from two sites at once | Both lock the `Equipment` row; the second sees the first's minutes and is refused if the sum passes 1,440 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const BillableMinutes = (Working: number, MinPerDay: number, SupplierBreakdown: number) =>
  Math.max(Working, MinPerDay - SupplierBreakdown)

export const DayHireAmount = (Minutes: number, HourlyRateMinor: bigint) => (BigInt(Minutes) * HourlyRateMinor + 30n) / 60n

export async function SaveEquipmentLog(Tx: TTx, TenantId: string, L: TEquipmentLogInput) {
  const [Machine] = await Tx.select({ Id: Equipment.Id }).from(Equipment)
    .where(and(eq(Equipment.TenantId, TenantId), eq(Equipment.Id, L.EquipmentId))).for("update")
  if (!Machine) throw new AppError("EQUIPMENT_NOT_FOUND", 404)
  const [Day] = await Tx.select({ Used: sql<string>`coalesce(sum(${EquipmentDailyLogs.WorkingMinutes} + ${EquipmentDailyLogs.IdleMinutes} + ${EquipmentDailyLogs.BreakdownMinutes}), 0)` })
    .from(EquipmentDailyLogs)
    .where(and(eq(EquipmentDailyLogs.TenantId, TenantId), eq(EquipmentDailyLogs.EquipmentId, L.EquipmentId), eq(EquipmentDailyLogs.WorkDate, L.WorkDate), ne(EquipmentDailyLogs.SiteId, L.SiteId), ne(EquipmentDailyLogs.Status, "Reversed")))
  if (Number(Day?.Used ?? 0) + L.WorkingMinutes + L.IdleMinutes + L.BreakdownMinutes > 1440) throw new AppError("EQUIPMENT_DAY_EXCEEDED", 409)
  const [Prev] = await Tx.select({ End: EquipmentDailyLogs.MeterEndTenths }).from(EquipmentDailyLogs)
    .where(and(eq(EquipmentDailyLogs.TenantId, TenantId), eq(EquipmentDailyLogs.EquipmentId, L.EquipmentId), lt(EquipmentDailyLogs.WorkDate, L.WorkDate), ne(EquipmentDailyLogs.Status, "Reversed")))
    .orderBy(desc(EquipmentDailyLogs.WorkDate), desc(EquipmentDailyLogs.MeterEndTenths)).limit(1)
  if (L.MeterStartTenths !== null && Prev?.End != null && L.MeterStartTenths < Prev.End && !(await HasMeterReset(Tx, TenantId, L.EquipmentId, L.WorkDate))) throw new AppError("METER_DECREASED", 409)
  const Delta = L.MeterStartTenths !== null && L.MeterEndTenths !== null ? (L.MeterEndTenths - L.MeterStartTenths) * 6 : null
  const Flag = Delta !== null && Math.abs(Delta - L.WorkingMinutes) > 30 ? "MeterMismatch" : null
  const [Row] = await Tx.insert(EquipmentDailyLogs).values({ ...L, TenantId, Status: "Draft", Flag }).onConflictDoNothing().returning()
  return Row ?? (await GetLog(Tx, TenantId, L.Id))
}
```

Minutes per day are small integers, so `number` is safe there; money stays `bigint`. `TEquipmentLogInput` is validated at the edge (minutes 0–1,440 each, `MeterEndTenths ≥ MeterStartTenths`, `WorkDate` not in the future). `GetLog` reads by `Id` with the tenant filter (a retry returns the stored log); when no such row exists, the conflict was the `(EquipmentId, WorkDate, SiteId)` key and it throws `409 EQUIPMENT_LOG_EXISTS` with the existing id, or `404` when the id belongs to another tenant.

## Verify

- [ ] `[M]` Two logs for one machine and date summing above 1,440 minutes are refused, also in parallel.
- [ ] `[M]` A meter reading below the previous end without a reset is refused.
- [ ] `[S]` Minimum-hour billing: 5 h worked + 3 h idle → 8 h; 5 h worked + 3 h supplier breakdown → 5 h.
- [ ] `[S]` The monthly owned-equipment allocation job run twice posts once.
- [ ] `[A]` Telematics readings reconcile with site logs and flag differences above the tolerance.

## Pitfalls

- **Hours as decimals (`8.5`)** → monthly totals off by minutes → integer minutes, meter in tenths.
- **Typing the supplier's hours into our log** → we pay whatever is invoiced → our log first, invoice matched against it.
- **Minimum hours applied to breakdown days** → paying for a broken machine → minimum only on available hours.

## Related

`domains/construction/site-daily-reports.md` · `domains/construction/project-costing-budget-actual.md` · `backend/data/effective-dating.md` · `domains/accounting/accounts-payable.md` · `domains/inventory/stock-ledger.md` · `domains/booking/rentals-equipment-vehicles.md`