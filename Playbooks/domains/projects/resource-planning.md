# Resource planning (people on projects)

- **Situation:** who works on which project next month, allocating people by percentage or hours per week, "Ahmed is 150% booked", tentative bookings for a proposal not yet won, a person on leave or Eid holidays during an allocation, finding someone free with a skill, planned vs actual hours, a leaver still allocated after their last day.
- **Skip when:** booking shared rooms or equipment (`domains/projects/meeting-rooms.md`, `domains/booking/rentals-equipment-vehicles.md`); machine capacity in a factory (`domains/manufacturing/production-scheduling-capacity.md`); shift rosters (`domains/hr/shift-rosters.md`).
- **Decision:** an allocation is a row (employee, project, inclusive local date range, integer percent of that person's daily capacity, `Tentative` or `Confirmed`); a person's capacity on a day comes from the tenant work calendar and their approved leave, so holidays and leave count as zero, never as over-allocation; confirming checks, under a lock on the employee row, that confirmed percents on every working day of the range stay at or below 100 (warning by default, `409 OVER_ALLOCATED` in block mode), and tentative rows are shown but never block. Percent model, modes and codes are defaults when the project has none and the owner's rules win; the employee lock, the tenant filter, hidden cost and leave reasons, and range limits are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Allocations by percent and dates, a weekly view per person |
| Standard | Capacity from calendar and leave, over-allocation check, tentative vs confirmed, planned vs actual |
| Advanced | Role-based demand before naming people, skills search, scenario plans, cost and margin forecasts |

## Rules

### Minimum — always, never cut

- `Allocations(Id, TenantId, EmployeeId, ProjectId, RoleCode, StartsOn, EndsOn, Percent, Status, OverAllocated, Version)`, dates inclusive local `date`s, `CHECK ("Percent" BETWEEN 1 AND 100 AND "EndsOn" >= "StartsOn")`; a range is at most 366 days → else `400 VALIDATION_FAILED` (split longer plans into rows).
- The employee and project are loaded with `TenantId`; a project manager allocates only to projects they manage; anything else → `404`.
- Percent means a share of that day's capacity: an employee at 50% FTE allocated 100% works their own half day, never 8 hours.
- Edits carry `Version` (`409 EDIT_CONFLICT` on a stale one, `backend/data/concurrency.md`).
- Project managers see allocations and "unavailable" days of people, never leave types, medical reasons, salary or cost rates (cost only with `Payroll.ViewSalaries`, as `domains/hr/project-timesheets.md` says).

### Standard — adds

- Working days come from the calendar module (`IsWorkingDay`, `backend/data/working-days-holidays-calendar.md`) minus approved leave (`domains/hr/leave-balances.md`); a day with zero capacity is skipped by the check and shown greyed.
- Confirming or creating a `Confirmed` allocation locks the employee row (`FOR UPDATE`), then sums other confirmed percents per working day of the range in one query; days over 100 are returned as `OverAllocatedDays`. Block mode (tenant setting) refuses with `409 OVER_ALLOCATED { Days }`; warn mode saves and flags.
- Leave approved after allocations does not delete them: the heatmap shows the conflict and the project manager gets one notification per leave request.
- A `LastWorkingDate` set on an employee flags allocations ending after it and lists them for reassignment (`domains/hr/employee-onboarding-offboarding.md`).
- Planned vs actual: planned minutes = percent × capacity per day; actual = approved timesheet minutes for the same project and dates; variance per week.
- Tentative allocations carry a probability or a deal link and expire on a date unless confirmed; they never count in block mode.

### Advanced — adds

- Demand rows by role ("2 backend developers, March–May") filled by named allocations; unfilled demand appears in the hiring forecast.
- Skills search: people with a skill level who have at least N% free on every working day of a range, computed with the same query as the check.
- Scenario copies of the plan for what-if, never mixed into the live sums.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two confirmed 60% allocations in the same week | Second confirm returns `OverAllocatedDays` for the 5 working days; block mode → `409 OVER_ALLOCATED` |
| 100% allocation over a week containing two Eid holidays | Holidays have zero capacity: not over-allocated; planned minutes count 3 days |
| 60% + 60% where one overlaps only on a Friday off | No working day over 100 → no warning |
| Leave approved for days already 100% allocated | Allocation kept; conflict shown on the heatmap; project manager notified once |
| Tentative 50% on top of confirmed 100% | Saved; shown as 150% tentative load; block mode does not refuse it |
| Range 2026-01-01 to 2027-06-30, or `Percent` 0 or 250 | `400 VALIDATION_FAILED` |
| Manager allocates someone to another manager's project, or a foreign tenant's employee | `404` |
| Employee leaves 31 March, allocated until 30 June | Allocation flagged; heatmap shows 0 capacity after 31 March |
| Data at 100×: heatmap of 2,000 people × 26 weeks | Index `("TenantId", "EmployeeId", "EndsOn")` filtered by `"EndsOn" >= from AND "StartsOn" <= to`; weekly sums computed in SQL for one page of 50 people; no per-person loop |
| Twice / parallel: two managers confirm 60% for the same person at once | The employee row lock serialises them: the second sees the first and is warned or refused |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmAllocation(Ctx: TCtx, AllocationId: string, SeenVersion: number, Block: boolean) {
  return db.transaction(async (Tx) => {
    const [A] = await Tx.select().from(Allocations)
      .where(and(eq(Allocations.TenantId, Ctx.TenantId), eq(Allocations.Id, AllocationId))).for("update")
    if (!A || !(await ManagesProject(Tx, Ctx, A.ProjectId))) throw new AppError("ALLOCATION_NOT_FOUND", 404)
    if (A.Version !== SeenVersion) throw new AppError("EDIT_CONFLICT", 409)
    await Tx.select({ Id: Employees.Id }).from(Employees)
      .where(and(eq(Employees.TenantId, Ctx.TenantId), eq(Employees.Id, A.EmployeeId))).for("update")
    const Days = await AvailableDays(Tx, Ctx.TenantId, A.EmployeeId, A.StartsOn, A.EndsOn)
    let Over: { Day: string; Percent: number }[] = []
    if (Days.length > 0) {
      const Values = sql.join(Days.map((D) => sql`(${D}::date)`), sql`, `)
      const Rows = await Tx.execute<{ Day: string; Percent: number }>(sql`
        SELECT D."Day"::text AS "Day", (coalesce(sum(O."Percent"), 0) + ${A.Percent})::int AS "Percent"
        FROM (VALUES ${Values}) AS D("Day")
        LEFT JOIN "Allocations" O ON O."TenantId" = ${Ctx.TenantId} AND O."EmployeeId" = ${A.EmployeeId} AND O."Status" = 'Confirmed'
          AND O."Id" <> ${A.Id} AND D."Day" BETWEEN O."StartsOn" AND O."EndsOn"
        GROUP BY D."Day" HAVING coalesce(sum(O."Percent"), 0) + ${A.Percent} > 100
        ORDER BY D."Day" LIMIT 31`)
      Over = Rows.map((R) => ({ Day: String(R.Day), Percent: Number(R.Percent) }))
    }
    if (Over.length > 0 && Block) throw new AppError("OVER_ALLOCATED", 409, { Days: Over })
    await Tx.update(Allocations).set({ Status: "Confirmed", OverAllocated: Over.length > 0, Version: sql`${Allocations.Version} + 1` })
      .where(and(eq(Allocations.TenantId, Ctx.TenantId), eq(Allocations.Id, A.Id)))
    return { OverAllocatedDays: Over }
  })
}
```

`AvailableDays` returns the local dates in the range that are working days in the employee's calendar and not covered by approved leave, from one calendar load and one leave query. Every write that creates or widens a confirmed allocation goes through the same employee lock, so the sum cannot be beaten by two managers at once. The response lists at most 31 days; the heatmap shows the rest.

## Verify

- [ ] `[M]` A 400-day range and a percent of 0 are rejected with 400.
- [ ] `[M]` A project manager cannot see leave types or cost rates in the planning view.
- [ ] `[S]` Two parallel 60% confirmations for one person: exactly one is flagged (or refused in block mode).
- [ ] `[S]` A 100% allocation across Eid is not reported as over-allocated.
- [ ] `[S]` Approving leave on allocated days notifies the project manager once.
- [ ] `[A]` A skills search returns only people with the required free percent on every working day.

## Pitfalls

- **Capacity as a fixed 40 hours a week** → holidays and leave look like over-allocation, part-timers look free → calendar plus leave per day.
- **Over-allocation summed without a lock** → two managers both take the last 50% → employee row lock.
- **Tentative and confirmed added together for blocking** → proposals block real work → only confirmed rows block.

## Related

`domains/hr/project-timesheets.md` · `domains/hr/leave-balances.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/concurrency.md` · `domains/projects/tasks-boards.md` · `domains/hr/employee-onboarding-offboarding.md`
