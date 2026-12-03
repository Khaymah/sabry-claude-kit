# Shift rosters

- **Situation:** planning next week's or next month's shifts per team or branch, publishing the schedule, shift swaps between employees, minimum staff per shift, rotating patterns (morning / evening / night), changes after publishing, "جدول الورديات", "عايز ابدل ورديتي مع زميلي", a supervisor and HR editing the same roster.
- **Skip when:** everyone works one fixed shift all year: a standing shift assignment in `domains/hr/attendance-shifts.md` is enough.
- **Decision:** a roster is a versioned plan per team and period with states `Draft → Published`; supervisors edit `RosterShifts` rows (one per employee, shift date and segment) only in a draft, every publish validates the whole roster at once (labour limits, approved leave, coverage minimums) and writes the published version's rows as the dated assignments attendance reads; after publishing, a change or swap is a new version, past dates are never edited here (they go through punch corrections), and dates in an approved payroll period are frozen. Coverage rules, swap rules and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One team, weekly roster entered by the supervisor, published as a list |
| Standard | Several teams or branches, labour-limit and leave checks, coverage minimums, swap requests, notifications on change |
| Advanced | Rotation patterns generated automatically, skills per shift, open shifts employees can claim, fairness reports |

## Rules

### Minimum — always, never cut

- `Rosters (TenantId, TeamId, PeriodStart, PeriodEnd, Version, Status)` unique `(TenantId, TeamId, PeriodStart, Version)`; `RosterShifts (TenantId, RosterId, EmployeeId, ShiftDate, Segment, ShiftTemplateId)` unique `(RosterId, EmployeeId, ShiftDate, Segment)`. A period is at most 31 days.
- `ShiftDate` is the Africa/Cairo date the shift starts, the same key attendance uses; shift instants come from the template's local times and the zone (`domains/hr/attendance-shifts.md`).
- Edits carry the roster's `Version`: `UPDATE … WHERE "Id" = $1 AND "TenantId" = $2 AND "Version" = $3 AND "Status" = 'Draft'`; no row → `409 ROSTER_VERSION_CONFLICT` with the current version (`backend/data/concurrency.md`).
- A supervisor edits only teams in their scope and only employees assigned to that team on each date; another team's, branch's or tenant's employee or roster id → `404` (`backend/auth/scoped-access.md`).
- Rosters for dates inside an approved or locked payroll period → `409 PAYROLL_PERIOD_FROZEN` (default code); dates before today are read-only here.
- Edge bounds: at most 5,000 shift rows per save, templates belong to the tenant, segment 1–3.

### Standard — adds

- Publish validates every employee-week with `CheckWorkingTime` (`domains/hr/working-hours-labour-law-egypt.md`), approved or pending leave (`domains/hr/leave-balances.md`), public holidays and weekly off days, and coverage (`CoverageRules (TeamId, Weekday, ShiftTemplateId, MinHeadcount)`); all problems return together as `400 VALIDATION_FAILED` `Details`, coverage shortfalls as warnings the supervisor must acknowledge.
- Publishing is one transaction: the roster becomes `Published` by a conditional update, its rows become the dated assignments for those dates, the previous published version of the same period becomes `Superseded`, and one batched outbox write enqueues attendance recompute and the notifications.
- Change after publish: copy to version n+1 as `Draft`, edit, publish again; employees whose shifts changed are notified with the diff, the others are not.
- Swap request: employee A proposes, employee B accepts, the supervisor approves; approval re-runs the checks for both employees on both dates and publishes a new version; any change to either day since the request was made → `409 ROSTER_VERSION_CONFLICT`.
- Leave approved after publish puts a conflict flag on the shift and the coverage view; the roster is never changed by the leave module.

### Advanced — adds

- Rotation patterns (`4 on / 2 off`, morning–evening–night) generate a draft from a start offset per employee; generated rows are ordinary editable rows.
- Open shifts: unassigned shifts employees can claim; a claim is a conditional insert guarded by the unique key plus the labour check.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Night shift 23:00–07:00 Thursday followed by a morning shift 08:00 Friday | Publish fails with `rest_between_shifts` for Friday in `Details` |
| Employee with approved annual leave rostered on Monday | Publish fails for that shift with `Code: "on_leave"` |
| Coverage for the evening shift is 3, roster has 2 | `409 ROSTER_WARNINGS` listing the shortfall; publish proceeds only when resent with `AcknowledgeWarnings: true`, recorded |
| Swap accepted by B, but the supervisor changed A's Tuesday meanwhile | `409 ROSTER_VERSION_CONFLICT`; the swap is re-proposed against the new version |
| Supervisor edits a roster for last month inside a locked payroll period | `409 PAYROLL_PERIOD_FROZEN`; corrections go through attendance |
| Roster republished with one changed shift | Only the affected employee is notified; attendance recomputes only that employee-date |
| Supervisor of branch A adds an employee of branch B, or uses another tenant's template id | `404`; nothing is saved |
| Supervisor and HR save the same draft at once | The second gets `409 ROSTER_VERSION_CONFLICT` and reloads; no silent overwrite |
| Data at 100×: 2,000 employees × 31 days published at once | Rows written with one multi-row upsert per chunk of 500 employees; labour rules and leave for the period loaded once with `inArray`; checks in memory; index `(TenantId, EmployeeId, ShiftDate)` |
| Twice / parallel: publish clicked twice | Conditional `Status = 'Draft'` update: one publish, the second gets `409 ROSTER_VERSION_CONFLICT` with the published version |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PublishRoster(Ctx: TCtx, RosterId: string, Version: number, AcknowledgeWarnings: boolean) {
  const Roster = await LoadRosterInScope(Ctx, RosterId)
  const Shifts = await LoadRosterShifts(Ctx.TenantId, RosterId)
  const { Errors, Warnings } = await ValidateRoster(Ctx.TenantId, Roster, Shifts)
  if (Errors.length) throw new AppError("VALIDATION_FAILED", 400, Errors)
  if (Warnings.length && !AcknowledgeWarnings) throw new AppError("ROSTER_WARNINGS", 409, Warnings)
  return db.transaction(async (Tx) => {
    const [Published] = await Tx.update(Rosters).set({ Status: "Published", PublishedBy: Ctx.UserId, PublishedAt: sql`now()` })
      .where(and(eq(Rosters.Id, RosterId), eq(Rosters.TenantId, Ctx.TenantId), eq(Rosters.Version, Version), eq(Rosters.Status, "Draft")))
      .returning()
    if (!Published) throw new AppError("ROSTER_VERSION_CONFLICT", 409)
    if (await PeriodFrozen(Tx, Ctx.TenantId, Roster.PeriodStart, Roster.PeriodEnd)) throw new AppError("PAYROLL_PERIOD_FROZEN", 409)
    await Tx.update(Rosters).set({ Status: "Superseded" })
      .where(and(eq(Rosters.TenantId, Ctx.TenantId), eq(Rosters.TeamId, Roster.TeamId), eq(Rosters.PeriodStart, Roster.PeriodStart),
        eq(Rosters.Status, "Published"), ne(Rosters.Id, RosterId)))
    const Changed = await DiffAgainstPrevious(Tx, Ctx.TenantId, Roster, Shifts)
    await EnqueueMany(Tx, Ctx.TenantId, Changed.flatMap((C) => [
      { Name: "RecomputeAttendance", Data: { EmployeeId: C.EmployeeId, ShiftDate: C.ShiftDate }, SingletonKey: `Attendance:${C.EmployeeId}:${C.ShiftDate}` },
      { Name: "NotifyShiftChange", Data: C, DedupeKey: `Roster:${RosterId}:${C.EmployeeId}:${C.ShiftDate}` },
    ]))
    return Published
  })
}
```

Validation runs before the transaction so no lock waits on it; the conditional update on `Version` and `Draft` makes a roster edited meanwhile fail the publish. Attendance reads the shift of the `Published` version for each date.

## Verify

- [ ] `[M]` Two parallel saves of one draft: one succeeds, one gets `409 ROSTER_VERSION_CONFLICT`.
- [ ] `[M]` A supervisor cannot add an employee outside their team (404).
- [ ] `[S]` A roster with a rest violation and a leave conflict returns both in `Details`.
- [ ] `[S]` Republishing with one change notifies one employee and recomputes one employee-date.
- [ ] `[A]` A claimed open shift cannot be claimed twice.

## Pitfalls

- **Editing published rows in place** → employees act on a schedule that silently changed → versions and a diff notification.
- **Roster rows keyed by UTC date** → night shifts on the wrong day → the shift date in Africa/Cairo.
- **Checking labour limits per shift only** → weekly limits and rest between days missed → validate each employee-week.

## Related

`domains/hr/attendance-shifts.md` · `domains/hr/working-hours-labour-law-egypt.md` · `domains/hr/leave-balances.md` · `backend/data/concurrency.md` · `backend/auth/scoped-access.md` · `domains/messaging/notifications.md`
