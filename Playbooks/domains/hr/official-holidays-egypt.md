# Official holidays for payroll (Egypt)

- **Situation:** paid public holidays for employees (الاجازات الرسميه), the Ministry of Labour decree for the private sector, Eid dates announced days before, a holiday moved to Thursday, holidays only for Christian employees, working on a holiday (double pay or a day in lieu), a holiday inside annual leave or on the weekly rest day, a holiday announced after payroll was calculated, "العيد اتأجل يوم والمرتبات اتحسبت".
- **Skip when:** the question is only counting working days for deadlines (`backend/data/working-days-holidays-calendar.md` owns the calendar itself); overtime multipliers in general (`domains/hr/overtime.md`).
- **Decision:** holidays are the shared tenant calendar's `Holidays` rows (lunar ones provisional until announced), and HR adds only what pay needs: per holiday the employee groups it applies to (`All`, or a group the decree names) and, per employee, an opt-in holiday group recorded with consent and restricted visibility; attendance, leave, overtime and payroll read "is this a paid holiday for this employee" through one function as of each shift date, and working one is an overtime entry in the `Holiday` category priced by the `OvertimeRates` row effective on the work date (`domains/hr/overtime.md`), stored as the premium on top of the salary that already pays the holiday ("double pay" for a monthly employee = 10,000 bps, one extra day), or converted to a day in lieu (never both). A holiday added, moved or confirmed after a run was calculated marks it `Stale`; after lock, the difference is a `PayrollAdjustments` row. Which days are paid, for whom, and the work-on-holiday treatment come from the yearly decrees and are confirmed by the owner's HR or lawyer; nothing is hard-coded.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One calendar, all employees get every holiday, holiday work paid by one rule |
| Standard | Group-specific holidays, day in lieu option, late announcements handled in payroll, holiday inside leave |
| Advanced | Branches with different calendars, daily and hourly workers' holiday pay, several legal entities |

## Rules

### Minimum — always, never cut

- Holiday dates live only in `Holidays` (`backend/data/working-days-holidays-calendar.md`); HR never keeps a second list.
- `HolidayGroups (TenantId, CalendarId, Day, GroupCode)`: no row means the holiday applies to everyone; rows restrict it to the listed groups.
- An employee's holiday group is `EmployeeHolidayGroups (TenantId, EmployeeId, GroupCode, EffectiveFrom, ConsentAt)`, entered on the employee's request; it reveals religion for some groups, so it is special-category data: encrypted or kept off general profile responses, visible to HR payroll only, never to managers or in exports by default (`security/personal-data.md`, `security/privacy-law-egypt.md`).
- `IsPaidHoliday(Employee, ShiftDate)` is the one function attendance, leave, overtime and payroll call; it reads the employee's calendar (branch or tenant), the holiday's groups and the employee's groups effective on that date.
- Work on a holiday is an overtime entry in the `Holiday` category, priced by the `OvertimeRates` row effective on the work date (`domains/hr/overtime.md`; the lawyer enters the legal minimum there, no second rate table). A monthly salary already pays the holiday, so the row holds only the premium: legal "double pay" is 10,000 bps (one extra day's pay), not 20,000. Workers whose holiday is unpaid unless worked (daily, hourly) take the full rate from their own pay-group row. Or the entry converts to a day in lieu through the leave ledger when the policy and the employee choose it; one entry cannot be both.
- Calendar edits require `Hr.Calendar`; tenant filter on every query, UPDATE and DELETE; another tenant's calendar or holiday id → `404`.

### Standard — adds

- A holiday on the weekly rest day gives no extra day unless the policy row `HolidayOnRestDayCompensation` says so; the leave and overtime modules read the same rule.
- A holiday inside approved annual leave is not deducted from the balance (`domains/hr/leave-balances.md`); inside sick or unpaid leave, the policy row decides.
- Adding, moving or confirming a holiday enqueues recompute for the affected shift dates (attendance and overtime) and marks open runs covering them `Stale`; dates in locked periods produce adjustment rows for the differences (holiday premium gained or lost), as `PayrollAdjustments` rows (`domains/hr/payroll-runs.md`) with `SourceType = 'HolidayChange'`, `SourceId` = the holiday row's id, `SourcePeriod` = the month of the shift date, under the shared unique `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)`.
- Lunar holidays entered provisionally in November for next year (the calendar job reminds HR); payroll for a period with a provisional holiday shows a warning on the run until it is confirmed.
- Daily and hourly workers: whether official holidays are paid to them, and how, is a policy row the lawyer confirms (`domains/hr/daily-part-time-workers.md`).

### Advanced — adds

- Branch calendars when branches follow different decrees or sectors; the employee's calendar is their branch's on the shift date.
- Yearly holiday report per group for the owner to check against the decree before the year starts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Eid al-Fitr entered provisionally 30–31 March, announced as 31 March–1 April after the March run was calculated | Rows corrected and confirmed; affected shift dates recomputed; March run `Stale` until recalculated |
| Same change found after March was locked; a cashier worked 1 April as a normal day, now a holiday | April run (open) prices it as holiday work; any March difference becomes an adjustment row |
| Monthly basic 9,000 EGP, divisor 30 days × 8 h, works 8 hours on a paid holiday, `Holiday` premium 10,000 bps | Premium line 480 × 900,000 × 10,000 ÷ (14,400 × 10,000) = 300.00; month pays 9,300.00 |
| Government moves Wednesday 23 July to Thursday 24 July | Holiday row moved; employees who worked the 24th as normal and the 23rd off get recomputed days; stored leave deadlines untouched |
| Holiday falls on Friday, the weekly rest day | No extra day off and no premium unless `HolidayOnRestDayCompensation` is set |
| Employee on 5 days annual leave spanning a holiday | 4 days deducted; the holiday is not leave |
| Holiday restricted to the group the employee opted into; employee works it | Holiday-work premium for that employee; colleagues outside the group work it as a normal day |
| Employee asks for a day in lieu after the premium was paid in a locked run | `409` (default `HOLIDAY_ALREADY_COMPENSATED`): one compensation per entry |
| Manager requests the employee's holiday group | Field absent from the response; group lists are HR payroll only |
| Tenant admin edits a holiday on another tenant's calendar id | `404` |
| Data at 100×: 10,000 employees, a holiday moved affecting two dates | One `EnqueueMany` of 20 jobs (chunks of 500 employees, `DedupeKey` per holiday change and chunk); each job loads holidays, groups, attendance and rates for its chunk with one `inArray` query per table and writes entries with one multi-row upsert |
| Twice / parallel: two HR users confirm the same Eid change | Unique `(TenantId, CalendarId, Day)` and conditional confirm: one change, one recompute set; adjustment keys stop duplicates |

## Example — Standard, Bun + Hono + Drizzle

```ts
type THolidayCalendar = { Holidays: Map<string, { IsProvisional: boolean; Groups: Set<string> }> }

export function IsPaidHoliday(Cal: THolidayCalendar, EmployeeGroups: { GroupCode: string; EffectiveFrom: string }[], ShiftDate: string) {
  const H = Cal.Holidays.get(ShiftDate)
  if (!H) return { Paid: false, Provisional: false }
  if (H.Groups.size === 0) return { Paid: true, Provisional: H.IsProvisional }
  const Member = EmployeeGroups.some((G) => G.EffectiveFrom <= ShiftDate && H.Groups.has(G.GroupCode))
  return { Paid: Member, Provisional: H.IsProvisional }
}

export function HolidayWorkLine(Minutes: bigint, MonthlyBaseMinor: bigint, DivisorMinutes: bigint, PremiumBps: bigint, InLieu: boolean) {
  if (InLieu) return { Kind: "DayInLieu" as const, LeaveUnits: 2n }
  const Denominator = DivisorMinutes * 10_000n
  return { Kind: "Pay" as const, AmountMinor: (Minutes * MonthlyBaseMinor * PremiumBps + Denominator / 2n) / Denominator }
}
```

The calendar map is loaded once per chunk for the period's range, with the holiday groups joined in; `LeaveUnits: 2n` is one day in half-day units, as in `domains/hr/leave-balances.md`. `PremiumBps` is the `OvertimeRates` `Holiday` row effective on the work date and `DivisorMinutes` the policy's days × hours × 60 (14,400 for 30 × 8), never literals; dividing once by the whole denominator avoids rounding an hourly rate first. A day in lieu is granted for a full day worked; part days are paid.

## Verify

- [ ] `[M]` `grep -rnE "'(01-07|04-25|05-01|07-23|10-06)'" src/` finds no holiday dates in code.
- [ ] `[M]` A manager-facing response never contains the employee's holiday group.
- [ ] `[S]` Moving a holiday after calculation makes the run `Stale`; after lock it produces adjustments only.
- [ ] `[S]` A holiday entry compensated by a day in lieu has no pay line, and vice versa.
- [ ] `[A]` Two branches on different calendars get different holiday pay for the same date.

## Pitfalls

- **A Christian / Muslim flag on the employee profile** → religion exposed to everyone who opens the profile → opt-in holiday group, HR payroll only.
- **Holiday list duplicated in the HR module** → deadlines and payroll disagree → one shared `Holidays` table.
- **Late Eid announcement fixed by editing locked payslips** → bank paid one figure, records show another → `Stale` before lock, adjustments after.

## Related

`backend/data/working-days-holidays-calendar.md` · `domains/hr/overtime.md` · `domains/hr/leave-balances.md` · `domains/hr/attendance-shifts.md` · `domains/hr/working-hours-labour-law-egypt.md` · `security/privacy-law-egypt.md`
