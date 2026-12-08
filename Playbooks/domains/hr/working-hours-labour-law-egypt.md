# Working hours under Egyptian labour law

- **Situation:** maximum daily and weekly hours, breaks, rest between shifts, weekly rest day, Ramadan hours, limits for minors or other protected groups, "الورديه دي مخالفه لقانون العمل؟", "ساعات رمضان", checking a roster or an overtime request against the law, a new labour law that changes the numbers.
- **Skip when:** the project only records attendance and never plans shifts or approves overtime; then nothing here is enforced, and `domains/hr/attendance-shifts.md` is enough.
- **Decision:** every legal working-time limit is a dated `LabourRules` row per tenant (rule key, integer value with unit, who it applies to, effective range, source, confirmed by), entered and confirmed by the owner's lawyer or HR, and one pure `CheckWorkingTime` function validates shift templates, rosters and overtime requests against the rows effective on each shift date, returning every violation at once. Egypt's Labour Law No. 14 of 2025 replaced Law No. 12 of 2003 (the lawyer confirms its effective date, its executive decrees and each value); no limit is ever a constant in code. Rule keys, codes and the override policy are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One shift pattern; limits shown as warnings on the shift template |
| Standard | Rosters and overtime are checked before publish or approval; Ramadan hours; violations block |
| Advanced | Protected groups (minors, specific categories), several legal entities or sectors with different rules, compliance reports |

## Rules

### Minimum — always, never cut

- `LabourRules (TenantId, RuleKey, ValueInt bigint, Unit, AppliesTo, EffectiveFrom date, EffectiveTo date NULL, Source, Note, ConfirmedBy, ConfirmedAt)`; units are `Minutes`, `Days`, `Bps`, `MinorUnits` (EGP piasters, e.g. `MinimumWageMonthlyMinor`) or `Flag` (0/1, e.g. `RepeatProbationAllowed`), never fractional hours; a rule whose answer is prose for HR (what continuing after a fixed term means) keeps the lawyer's text in `Note`. This one table also holds the HR keys other playbooks read (`ProbationMaxDays`, `PenaltyMaxDaysPerMonth`, `MinimumWageMonthlyMinor`). Each tenant gets its own rows seeded from a platform template at onboarding (`domains/saas/tenant-onboarding.md`), so no row has a null `TenantId`.
- Non-overlap per `(TenantId, RuleKey, AppliesTo)` by an exclusion constraint on `daterange("EffectiveFrom", "EffectiveTo")` (needs `btree_gist`); a violation maps to `409 PERIOD_OVERLAP` (`backend/data/effective-dating.md`).
- A seeded row is `ConfirmedBy IS NULL` until the owner's lawyer or HR confirms it; checks still run on unconfirmed rows, and every screen that shows a violation shows "unconfirmed rule" next to it.
- The rule used is the one effective on the **shift date** (`domains/hr/attendance-shifts.md`), not today; no row for a needed key → `409 LABOUR_RULE_MISSING` (default code), never "no limit".
- When several rows apply on one date (`All`, `Ramadan`, `Minor`), the most protective value wins: the smallest maximum, the largest minimum rest.
- Worked minutes come from instants (`timestamptz`) computed in Africa/Cairo with its DST rules, minus unpaid breaks; never `End − Start` on local clock times.
- Rule rows are edited only by a user with `Hr.LabourRules`; tenant filter on every query, UPDATE and DELETE; another tenant's rule id → `404`. Values are bounded at the edge (minutes 0–10,080, days 0–366, bps 0–100,000, minor units 0–10^12, flag 0 or 1).

### Standard — adds

- Keys checked by default: `DailyMinutesMax`, `WeeklyMinutesMax`, `MaxConsecutiveMinutes` (work before a break), `MinBreakMinutes`, `MaxDailySpanMinutes` (first start to last end including breaks), `MinRestBetweenShiftsMinutes`, `WeeklyRestMinutes`, `DailyOvertimeMinutesMax`. The values under Law 12 of 2003 as commonly applied (8 h a day, 48 h a week, at least one hour of breaks, no more than 5 consecutive hours, a 10-hour span, 24 hours weekly rest) are seed rows for the lawyer to confirm against the new law, not facts.
- `CheckWorkingTime` runs on: saving a shift template, publishing a roster (`domains/hr/shift-rosters.md`), approving an overtime request (`domains/hr/overtime.md`). It returns all violations as `400 VALIDATION_FAILED` `Details` (one per shift date and key), never only the first.
- A violation blocks unless the rule key allows an override (`AllowsOverride` per key, set by the lawyer: urgent work, inventory) and a user with `Hr.LabourOverride` records a reason; the override is audited (`backend/data/audit-log.md`) and listed in a monthly compliance report.
- Ramadan hours are `AppliesTo = 'Ramadan'` rows whose range is that year's Ramadan, provisional until announced (`backend/data/working-days-holidays-calendar.md`); which employees get them (all, or Muslim employees only) is a tenant policy the lawyer confirms.
- A rule change effective on a date re-checks published future rosters from that date and lists the violations for HR; past days are never re-judged.

### Advanced — adds

- Protected groups (minors, other categories the law names) are `AppliesTo` values derived from employee attributes as of the shift date (age from the birth date in `domains/egypt/national-id.md`), never a flag someone must remember.
- Per legal entity or sector rule sets when one tenant runs companies under different regimes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Night shift 22:00–07:00 with a 60-minute break, daily max 480 | 480 worked minutes: passes; a 22:00–08:00 shift is `400` with `Code: "daily_hours"` for that shift date |
| Shift ends 23:00, next starts 07:00, minimum rest 720 minutes | `400` `Code: "rest_between_shifts"`, `Params: { Rest: 480, Min: 720 }` |
| The DST change night inside a shift | Minutes from instants: the 22:00–06:00 shift counts 420 or 540 minutes, and is checked as such |
| Ramadan row (360 minutes) and a regular row (480) both cover a date | 360 applies: the most protective value |
| Roster published in February for March; the lawyer enters a new weekly maximum effective 1 March | Future March shifts re-checked; HR gets the list of violations; February untouched |
| Overtime approval that would make the day exceed `DailyOvertimeMinutesMax` | `400 VALIDATION_FAILED` unless the key allows override and the approver records a reason |
| No `MinRestBetweenShiftsMinutes` row for the tenant | `409 LABOUR_RULE_MISSING`; the roster cannot be published until HR enters it |
| Seeded row never confirmed by the lawyer | Checks run; the violation screen and the compliance report mark the rule as unconfirmed |
| Tenant admin sends an UPDATE for another tenant's rule id | `404`; the `WHERE` carries the caller's `TenantId`, nothing changes |
| Rule value `-5` or `999999` minutes | `400 VALIDATION_FAILED` with the field and bounds |
| Data at 100×: roster of 5,000 employees × 31 days published at once | Rules for the month loaded once (one query on `(TenantId, RuleKey, EffectiveFrom)`), shifts loaded per chunk of 500 employees with `inArray`; the pure check runs in memory, about 155,000 shift-days in well under a second |
| Twice / parallel: two HR users enter the same new rule row at once | Exclusion constraint: one row; the second gets `409 PERIOD_OVERLAP` |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "LabourRules" ADD CONSTRAINT "LabourRulesNoOverlap" EXCLUDE USING gist
  ("TenantId" WITH =, "RuleKey" WITH =, "AppliesTo" WITH =, daterange("EffectiveFrom", "EffectiveTo") WITH &&);
```

```ts
type TSegment = { ShiftDate: string; Start: Date; End: Date; BreakMinutes: number }
type TLimits = { DailyMinutesMax: number; WeeklyMinutesMax: number; MaxDailySpanMinutes: number; MinRestBetweenShiftsMinutes: number }
type TViolation = { Field: string; Code: string; Params: Record<string, number> }

const Minutes = (A: Date, B: Date) => Math.round((B.getTime() - A.getTime()) / 60_000)

export function CheckWorkingTime(Week: TSegment[], Limits: TLimits): TViolation[] {
  const Out: TViolation[] = []
  const Sorted = [...Week].sort((A, B) => A.Start.getTime() - B.Start.getTime())
  const ByDate = Map.groupBy(Sorted, (S) => S.ShiftDate)
  let WeekMinutes = 0
  for (const [ShiftDate, Day] of ByDate) {
    const Worked = Day.reduce((Sum, S) => Sum + Minutes(S.Start, S.End) - S.BreakMinutes, 0)
    const Span = Minutes(Day[0].Start, Day[Day.length - 1].End)
    WeekMinutes += Worked
    if (Worked > Limits.DailyMinutesMax) Out.push({ Field: `Shifts.${ShiftDate}`, Code: "daily_hours", Params: { Worked, Max: Limits.DailyMinutesMax } })
    if (Span > Limits.MaxDailySpanMinutes) Out.push({ Field: `Shifts.${ShiftDate}`, Code: "daily_span", Params: { Span, Max: Limits.MaxDailySpanMinutes } })
  }
  for (let I = 1; I < Sorted.length; I++) {
    if (Sorted[I].ShiftDate === Sorted[I - 1].ShiftDate) continue
    const Rest = Minutes(Sorted[I - 1].End, Sorted[I].Start)
    if (Rest < Limits.MinRestBetweenShiftsMinutes) Out.push({ Field: `Shifts.${Sorted[I].ShiftDate}`, Code: "rest_between_shifts", Params: { Rest, Min: Limits.MinRestBetweenShiftsMinutes } })
  }
  if (WeekMinutes > Limits.WeeklyMinutesMax) Out.push({ Field: "Shifts", Code: "weekly_hours", Params: { Worked: WeekMinutes, Max: Limits.WeeklyMinutesMax } })
  return Out
}
```

`Limits` are resolved per shift date by the caller (most protective row wins); a week that spans a rule change is checked in two parts. The caller throws `400 VALIDATION_FAILED` with the whole list as `Details`. `Map.groupBy` needs Node 21+ or a current Bun (checked on Bun 1.4); check your runtime version.

## Verify

- [ ] `[M]` `grep -rnE "480|2880|48 \* 60|8 \* 60" src/hr` finds no working-time limit in code.
- [ ] `[M]` A missing rule key fails with `409 LABOUR_RULE_MISSING`, never passes silently.
- [ ] `[S]` A roster with three different violations returns all three in `Details`.
- [ ] `[S]` An override without a reason or without `Hr.LabourOverride` is rejected; with both it is in the audit log.
- [ ] `[A]` An employee who turns 18 mid-month switches from `Minor` rules on the birthday's shift date.

## Pitfalls

- **Hours from local clock times** → DST nights off by an hour → instants in the tenant zone.
- **Limits hard-coded from the old law** → silently wrong after a new labour law (Law 14 of 2025, to confirm) → dated rows confirmed by the lawyer.
- **Returning only the first violation** → supervisors fix one shift at a time → all violations in `Details`.

## Related

`domains/hr/attendance-shifts.md` · `domains/hr/shift-rosters.md` · `domains/hr/overtime.md` · `backend/data/effective-dating.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/time-zones.md`
