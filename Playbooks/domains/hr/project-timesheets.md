# Project timesheets

- **Situation:** employees log hours per project and task, weekly timesheet submission and approval, billable vs non-billable hours, billing clients by the hour, project cost from people's time, hourly staff paid from timesheets, "التايم شيت", "الساعات اتسجلت على مشروع غلط بعد ما الفاتورة طلعت", a week that crosses the month end.
- **Skip when:** time comes only from attendance punches and is never split by project (`domains/hr/attendance-shifts.md`); a task tracker's own time log with no approval, billing or pay effect.
- **Decision:** a timesheet is one row per employee and week with states `Draft → Submitted → Approved → Locked`, holding `TimeEntries` (work date in Africa/Cairo, project, task, integer minutes, billable flag); approval is per project by that project's manager, freezes the bill rate and cost rate effective on each work date onto the entry, and approved entries feed client invoicing and, for hourly-paid staff, payroll quantities; an invoiced or locked entry is never edited, a correction is a reversing entry plus a new one. Week start, states and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Internal project hours for reporting; one approver |
| Standard | Billable hours invoiced to clients, approval per project manager, cost rates, lock periods |
| Advanced | Hourly-paid staff from timesheets, budgets and burn alerts, rate cards per client and role, utilisation reports |

## Rules

### Minimum — always, never cut

- Minutes are integers (1–1,440 per user-entered entry; only the system writes negative reversing entries); the sum per employee and work date ≤ 1,440, checked under a lock on the timesheet row, never only in the form.
- `WorkDate` is a local `date`; the week is `[WeekStart, WeekStart + 7)` with `WeekStart` per tenant (default Saturday); entries for dates outside the timesheet's week → `400 VALIDATION_FAILED`.
- An entry's project must be open on the work date and the employee a member of it on that date → else `409 PROJECT_NOT_OPEN` or `404` for a project outside the tenant or membership.
- Status moves by conditional update (`WHERE "Status" = 'Submitted'`); the approver is the project's manager, never the employee; entries change only while the timesheet is `Draft` → else `409 TIMESHEET_NOT_DRAFT` (default code).
- Tenant filter in every query, UPDATE and DELETE; a project manager reads entries of their projects only; an entry or timesheet id outside that → `404`.
- Cost rates (derived from salary) are visible only with `Payroll.ViewSalaries` (`domains/hr/salary-structures-grades.md`); project managers see hours and bill rates, never cost per person. Note text ≤ 1,000 chars.

### Standard — adds

- Approval per project line: a timesheet with three projects is `Approved` when every project line is approved; a rejected line returns the whole timesheet to `Draft` with the reason, keeping approved lines' decisions only if their entries did not change.
- At approval each entry stores `BillRateMinor` and `CostRateMinor` effective on its `WorkDate` (`backend/data/effective-dating.md`); later rate changes never touch approved entries.
- Billing reads approved billable entries with `InvoiceId IS NULL` and stamps them in the invoice transaction by a conditional update; an entry already stamped fails that invoice line, so hours are billed once; any edit or reopen request touching a stamped entry → `409 ENTRY_INVOICED`.
- Periods lock monthly: entries with a work date in a locked month are read-only; a correction creates a reversing entry (negative minutes, same rates, `ReversesEntryId`) and a new entry in the current open week, both approved again.
- A week crossing the month end is split by work date for payroll and billing; the timesheet stays one row.
- Missing timesheets are a query (employees with no submitted week), reminded by a job on the tenant's deadline (`backend/workflows/reminders-escalations.md`).

### Advanced — adds

- Hourly staff: approved minutes become a payroll quantity per work date, priced in the run at the rate effective on that date (`domains/hr/daily-part-time-workers.md`); salaried staff's timesheets never change pay.
- Budgets: project burn = sum of approved minutes × cost rate, alert at the owner's thresholds; utilisation = billable ÷ available minutes from the work calendar.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Entries for one day sum to 1,500 minutes | `400 VALIDATION_FAILED` on that date with the total and the max |
| Week 28 Jan – 3 Feb, January locked on 31 Jan | Entries on 28–31 Jan read-only after the lock; 1–3 Feb editable while the timesheet is `Draft` |
| Hours moved to another project after the client invoice was issued | `409 ENTRY_INVOICED`; correction by a reversing entry and a new entry, credit handled by billing (`domains/accounting/credit-notes.md`) |
| Bill rate raised on 15 March, entries on the 10th approved on the 20th | Entries on the 10th carry the old rate |
| One of three project managers rejects her line | Timesheet back to `Draft`; unchanged lines of the other projects keep their approval |
| Employee logs time on a project closed last week | `409 PROJECT_NOT_OPEN` |
| Project manager opens an entry of a project he does not manage, or of another tenant | `404` |
| Project manager requests the utilisation report with cost columns | Cost columns omitted without `Payroll.ViewSalaries`; hours and bill amounts returned |
| Data at 100×: 500 consultants × 10 entries a day × 5 years ≈ 6M entries | Index `(TenantId, ProjectId, WorkDate)` for billing and reports, `(TenantId, TimesheetId)` for editing; reports aggregate with `GROUP BY` over a date range ≤ 366 days, never loading entries into JS |
| Twice / parallel: two browser tabs submit the same timesheet | Conditional `Status = 'Draft'` update: one submission, the other `409 TIMESHEET_NOT_DRAFT` |
| Twice / parallel: two invoices generated for the same project at once | Stamping `WHERE "InvoiceId" IS NULL`: each entry lands on one invoice; the other invoice drops those lines |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddEntry(Tx: TTx, Ctx: TCtx, TimesheetId: string, Input: { ProjectId: string; WorkDate: string; Minutes: number; Billable: boolean; Note?: string }) {
  if (!Number.isInteger(Input.Minutes) || Input.Minutes < 1 || Input.Minutes > 1_440) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Minutes", Code: "out_of_range", Params: { Min: 1, Max: 1_440 } }])
  const [Sheet] = await Tx.select().from(Timesheets)
    .where(and(eq(Timesheets.Id, TimesheetId), eq(Timesheets.TenantId, Ctx.TenantId), eq(Timesheets.EmployeeId, Ctx.EmployeeId))).for("update")
  if (!Sheet) throw new AppError("NOT_FOUND", 404)
  if (Sheet.Status !== "Draft") throw new AppError("TIMESHEET_NOT_DRAFT", 409)
  if (Input.WorkDate < Sheet.WeekStart || Input.WorkDate >= AddDays(Sheet.WeekStart, 7)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "WorkDate", Code: "outside_week" }])
  await RequireOpenMembership(Tx, Ctx.TenantId, Input.ProjectId, Ctx.EmployeeId, Input.WorkDate)
  const [Day] = await Tx.select({ Total: sql<number>`coalesce(sum(${TimeEntries.Minutes}), 0)::int` }).from(TimeEntries)
    .where(and(eq(TimeEntries.TenantId, Ctx.TenantId), eq(TimeEntries.TimesheetId, TimesheetId), eq(TimeEntries.WorkDate, Input.WorkDate)))
  if (Day.Total + Input.Minutes > 1_440) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Minutes", Code: "day_over_24h", Params: { Total: Day.Total + Input.Minutes } }])
  const [Entry] = await Tx.insert(TimeEntries).values({ TenantId: Ctx.TenantId, TimesheetId, ...Input }).returning()
  return Entry
}
```

`AddEntry` runs on the caller's transaction: the route calls `db.transaction((Tx) => AddEntry(Tx, Ctx, Id, Input))`, and a timer stop (`domains/projects/time-tracking-billing.md`) calls it on its own `Tx`. The timesheet row lock serialises entries of one week, so two tabs cannot both pass the 24-hour check. `RequireOpenMembership` throws `404` for a project outside tenant or membership and `409 PROJECT_NOT_OPEN` for a closed one.

## Verify

- [ ] `[M]` Parallel inserts for one day cannot push the total over 1,440 minutes.
- [ ] `[M]` A project manager cannot read entries of a project he does not manage (404).
- [ ] `[S]` A rate change after approval leaves approved entries' rates unchanged.
- [ ] `[S]` Generating two invoices concurrently bills each entry once.
- [ ] `[A]` An hourly worker's approved minutes appear as payroll quantities priced at the work-date rate.

## Pitfalls

- **Rates joined at report time** → last year's revenue changes after a rate update → rates stamped at approval.
- **Editing invoiced entries** → invoice and hours disagree → reversing entries.
- **Cost per hour shown to project managers** → salaries derivable → cost columns behind the salary permission.

## Related

`domains/hr/attendance-shifts.md` · `domains/hr/daily-part-time-workers.md` · `domains/hr/salary-structures-grades.md` · `backend/data/effective-dating.md` · `backend/workflows/reminders-escalations.md` · `domains/accounting/credit-notes.md`
