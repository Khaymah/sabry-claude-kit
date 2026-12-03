# Overtime

- **Situation:** extra hours, working on the weekly day off or a public holiday, night overtime, overtime rates and caps, manager approval, "الاوفر تايم اتحسب غلط", a shift that runs past midnight into a holiday.
- **Skip when:** overtime is a fixed monthly allowance with no hour tracking: it is a pay item on the payslip (`domains/hr/payslips.md`).
- **Decision:** overtime is derived from attendance into `OvertimeEntries` (employee, work date, category, minutes) split at Africa/Cairo midnight, priced by a multiplier from a rate table versioned by effective date and read for the **work date**, and only approved entries reach payroll. Multipliers, caps, thresholds and the hourly-rate divisor are tenant policy rows, never constants: the legal minimums in Egyptian labour law are entered by the owner's HR or lawyer and change with the law. Status names, codes and rounding the project already uses win over these defaults.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Manual overtime requests approved by a manager, one rate |
| Standard | Derived from attendance, categories (weekday, night, rest day, holiday), caps, payroll integration |
| Advanced | Pre-approval, time-off-in-lieu instead of pay, per-grade or per-contract rates |

## Rules

### Minimum — always, never cut

- Minutes are integers; amounts are integer minor units (`backend/data/money.md`). Multipliers are basis points (`15000` = ×1.5) stored on the rate row.
- `OvertimeRates (TenantId, Category, MultiplierBps, EffectiveFrom, EffectiveTo)` with no overlapping ranges per category (exclusion constraint on `daterange("EffectiveFrom", "EffectiveTo")` with `"TenantId" WITH =, "Category" WITH =`, which needs `btree_gist`). The rate used is the one effective on the work date, not on the approval or payroll date.
- The base is the monthly salary in effect on the work date and the policy's divisor in minutes (days × hours × 60, 14,400 for 30 × 8); the divisor is a policy value, stated, never `30 * 8` inline.
- Amount = `Minutes × MonthlyBaseMinor × MultiplierBps ÷ (DivisorMinutes × 10,000)`, integer math, divided once and rounded once per entry by the stated rule; an hourly rate is never rounded first.
- The `Holiday` category: for monthly staff, whose salary already pays the holiday, `MultiplierBps` is only the premium on top (double pay = `10000`, as in `domains/hr/official-holidays-egypt.md`); daily and hourly workers get the full rate for the minutes worked (their own category row). The value is the lawyer's dated row, not a fixed fact.
- Only `Approved` entries reach payroll. Approval is a conditional update `WHERE "Status" = 'Pending'`; the approver is in scope and is not the employee (`backend/auth/rbac.md`).
- Tenant filter on every query, UPDATE and DELETE; an entry id outside tenant or the approver's scope → 404. Manual requests are bounded at the edge: minutes 1–1,440 per day, a work date within the open payroll period or the 31 days before, reason ≤ 500 chars.
- No rate row effective for the work date → the calculation fails with `409 OVERTIME_RATE_MISSING` (default code), never a zero or a default multiplier.

### Standard — adds

- Entries are derived by the attendance job (`domains/hr/attendance-shifts.md`): minutes past the scheduled end (and before the start when the policy counts early arrival), all minutes on a rest day or public holiday.
- A segment that crosses local midnight is split at 00:00 Africa/Cairo; each part takes the category of its own date (a weekday evening running into a holiday).
- A minimum threshold (minutes below it are not overtime) and a rounding block (for example 15 minutes, floor) are policy values applied once per entry.
- Daily and monthly caps from policy: minutes above a cap are stored as `OverCap` with the excess, visible to the manager, never silently dropped.
- Recomputing a day replaces only `Pending` entries for that day; approved entries in an open period are flagged for re-approval; entries in a locked payroll period change only through an adjustment in the next run (`domains/hr/payroll-runs.md`).
- Employees marked exempt (with `EffectiveFrom`) produce no entries.

### Advanced — adds

- Pre-approval: a planned overtime request with a minute budget; derived minutes above the budget need a second approval.
- Time off in lieu: an approved entry converts to leave units through the leave ledger (`domains/hr/leave-balances.md`) instead of pay, chosen per entry, never both.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Shift 20:00–04:00 the night before a public holiday, out at 05:00 | 00:00–04:00 regular shift time; 04:00–05:00 overtime in the holiday category; the split is at Cairo midnight |
| Works the weekly day off with no shift assigned | All worked minutes are one rest-day entry, pending approval |
| Stays 7 minutes after shift end, threshold 30 | No entry |
| Monthly cap reached on the 20th | Later entries stored as `OverCap` with their minutes; payroll pays none of them unless a manager overrides with a reason |
| Rate row changes on the 1st; overtime worked on the 31st, approved on the 2nd | Priced with the rate effective on the 31st |
| Salary raise effective on the 15th | Hours on the 10th use the old base; hours on the 20th the new one |
| Approved after the period's payroll was locked | Paid as an adjustment line in the next run, referencing the entry |
| Public holiday added to the calendar after the fact | Pending entries for that date are recomputed; approved ones in an open run are flagged; locked ones get an adjustment |
| Rate tables with overlapping effective ranges entered by an admin | Rejected by the exclusion constraint |
| Manager approves an entry id of an employee outside their scope or tenant | 404; the scope predicate is in the approving `UPDATE`'s `WHERE` |
| Data at 100×: 10,000 employees, daily derivation, ≈3M entries a year | Job per tenant per date in chunks of 500 employees; rates for the date range loaded once per chunk (not `RateFor` per entry); entries written with one multi-row upsert per chunk; index `(TenantId, EmployeeId, WorkDate)`; payroll reads one `GROUP BY EmployeeId, Category` per period |
| Twice / parallel: derivation job runs twice for one day | Unique `(TenantId, EmployeeId, WorkDate, Category, Source)`: upsert, same result |
| Twice / parallel: two managers approve the same entry | Conditional update: one approval; the second sees `Approved` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RateFor(TenantId: string, Category: string, WorkDate: string) {
  const [Rate] = await db.select().from(OvertimeRates)
    .where(and(eq(OvertimeRates.TenantId, TenantId), eq(OvertimeRates.Category, Category),
      lte(OvertimeRates.EffectiveFrom, WorkDate), or(isNull(OvertimeRates.EffectiveTo), gt(OvertimeRates.EffectiveTo, WorkDate))))
    .limit(1)
  if (!Rate) throw new AppError("OVERTIME_RATE_MISSING", 409, { Category, WorkDate })
  return Rate
}

export function OvertimeAmount(Minutes: bigint, MonthlyBaseMinor: bigint, DivisorMinutes: bigint, MultiplierBps: bigint) {
  const Numerator = Minutes * MonthlyBaseMinor * MultiplierBps
  const Denominator = DivisorMinutes * 10_000n
  return (Numerator + Denominator / 2n) / Denominator
}

export function SplitAtLocalMidnight(Start: Date, End: Date, Zone: string) {
  const LocalDate = formatInTimeZone(Start, Zone, "yyyy-MM-dd")
  const Midnight = fromZonedTime(`${LocalDate}T00:00:00`, Zone)
  const NextMidnight = fromZonedTime(`${formatInTimeZone(new Date(Midnight.getTime() + 26 * 3_600_000), Zone, "yyyy-MM-dd")}T00:00:00`, Zone)
  return End <= NextMidnight ? [{ Start, End }] : [{ Start, End: NextMidnight }, ...SplitAtLocalMidnight(NextMidnight, End, Zone)]
}
```

`RateFor` serves single manual entries; the derivation job loads all categories' rates for its date range once. Half-up rounding here is a default; the owner's rule (floor is common for pay in the employee's disfavour, and may not be allowed) is a policy value.

## Verify

- [ ] `[M]` `grep` finds no literal overtime multiplier or divisor in code; all come from policy rows.
- [ ] `[M]` An entry with no effective rate fails loudly.
- [ ] `[S]` A shift crossing midnight into a holiday produces two entries with different categories.
- [ ] `[S]` Minutes above the monthly cap are stored as `OverCap` and are not in the payroll sum.
- [ ] `[A]` An entry converted to time off in lieu has a leave ledger entry and no payslip line.

## Pitfalls

- **Rate read at payroll time** → a rate change rewrites last month → read by work date.
- **Category by shift start date** → holiday hours paid at weekday rate → split at local midnight.
- **Excess over cap dropped** → disputes with no record → `OverCap` rows.
- **Hourly rate with floats** → piaster drift across thousands of entries → integers, one rounding per entry.

## Related

`domains/hr/attendance-shifts.md` · `domains/hr/payroll-runs.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/auth/rbac.md`
