# Court sessions and legal deadlines

- **Situation:** the hearings roll (رول الجلسات), recording what happened at each session (تأجيل / حجز للحكم / حكم), the next session date, appeal and objection deadlines from a judgment (ميعاد الاستئناف / النقض / المعارضة), "the appeal deadline passed and nobody noticed", reminders to the lawyer and the partner, a holiday on the last day, an Eid date not yet announced.
- **Skip when:** the firm only stores documents (`domains/legal/case-management.md`); internal task due dates with no legal effect (`backend/workflows/reminders-escalations.md` alone).
- **Decision:** a legal deadline is a stored `Deadlines` row computed once from a dated `DeadlineRules` row (trigger event, days, calendar or working days, last-day extension) and the court calendar of `backend/data/working-days-holidays-calendar.md`, shown with its legal reference and confirmed by the responsible lawyer; a provisional (unannounced) holiday counts as a working day, so the stored date is never later than the true one; an escalating reminder ladder runs until the deadline is marked `Filed` with evidence or `Waived` by a partner with the client's instruction, and an unfiled deadline at the end of its day becomes `Missed` and alerts the managing partner. Rule values are the firm's lawyers' to confirm, never ours; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Hearings calendar and manually entered deadlines with reminders |
| Standard | Deadlines computed from rule rows, outcome capture after every session, escalation to partners |
| Advanced | Several jurisdictions and courts, distance periods, deadline reports per lawyer, rule changes over time |

A missed deadline is the worst failure in a law firm: any firm with real cases uses at least Standard here.

## Rules

### Minimum — always, never cut

- `Hearings(Id, TenantId, MatterId, CourtCaseId, SessionOn date, Status: Scheduled | Held | Adjourned | Reserved | Decided | Struck, Outcome, NextSessionOn, AttendedBy, OutcomeRecordedAt)`; dates are local `date`s in `Africa/Cairo`.
- `Deadlines(Id, TenantId, MatterId, CourtCaseId, RuleId, TriggerOn, DueOn, InternalDueOn, Provisional, ResponsibleLawyerId, ConfirmedBy, Status: Open | Filed | Waived | Missed, FiledOn, FilingRef, WaivedBy, WaiveReason, Version)`; `DueOn` is stored at creation, never recomputed on read.
- Closing a deadline: `Filed` needs `FilingRef` and an uploaded receipt; `Waived` needs a partner and a reason that cites the client's written instruction. A guarded update `WHERE "Status" = 'Open'` does it; anything else → `409 DEADLINE_NOT_OPEN`.
- Reminders cannot be muted or snoozed by the responsible lawyer; they stop only on `Filed` or `Waived`.
- Access follows the matter (`domains/legal/case-management.md`): a deadline or hearing of a matter the user cannot open → `404`.

### Standard — adds

- `DeadlineRules(Id, TenantId, Jurisdiction, ProceedingType, TriggerEvent, Days, DayType: Calendar | Working, ExtendIfLastDayOff, EffectiveFrom, EffectiveTo, LegalReference, ConfirmedBy, ConfirmedOn)`; a rule without `ConfirmedBy` cannot be used (`409 RULE_NOT_CONFIRMED`). The rule in force is the one whose range covers `TriggerOn`; a law change is a new row, existing deadlines keep theirs.
- Default counting (each rule row may override, confirmed by the lawyer): the trigger day is not counted, the period ends at the end of its last day, and when `ExtendIfLastDayOff` is set a last day that is a holiday or court day off moves to the next working day of the court calendar.
- Provisional holidays (unannounced Eid dates) count as working days both when counting and when extending, and `Provisional = true` is set when one could move the date; once announced, an audited recompute may move the date later. Never rely on a holiday that may not happen.
- `InternalDueOn` = `DueOn` minus the firm's buffer (default 3 working days); reminders and the dashboard use it, the legal `DueOn` is shown beside it.
- A deadline is created `Open` with `ConfirmedBy` null; the responsible lawyer confirms the computed date and reference within one working day, else the ladder escalates as if overdue.
- Ladder (`backend/workflows/reminders-escalations.md`, offsets from `InternalDueOn`, owner's values): lawyer at −7, −3, −1 days and on the day; supervising partner from −2 days; managing partner on `DueOn` morning if still `Open`. Each step claims an `EscalationEvents` row once.
- A daily job marks `Open` deadlines whose `DueOn` ended (Cairo) as `Missed` and alerts the managing partner and the risk owner; a `Missed` deadline is never deleted or reopened, only annotated.
- Session outcome: by the end of `SessionOn`, the lawyer records the outcome; an adjournment requires `NextSessionOn` (creates the next hearing), a judgment creates draft deadlines from the matching rules; a hearing with no outcome by 20:00 Cairo escalates to the supervising partner.
- Hearing date changes by the court are edits with a reason; dependent deadlines are listed for an audited recompute that only the responsible lawyer confirms.

### Advanced — adds

- Distance periods and other per-case additions are inputs on the deadline (`AddedDays`, reason), confirmed by the lawyer.
- Per-lawyer and per-court load reports; a rule-change report lists open deadlines computed under the old row.

## Example rule rows (unconfirmed; the firm's lawyer confirms each before use)

These are illustrations of the row shape, not legal values: the trigger can differ by case (pronouncement or notification), exceptions apply, and no criminal row is given because Egypt's criminal procedure law was being replaced in 2025: the lawyer confirms which text and deadlines are in force.

| ProceedingType | TriggerEvent | Days | DayType | ExtendIfLastDayOff |
|---|---|---|---|---|
| Civil appeal | JudgmentPronounced | 40 | Calendar | true |
| Civil cassation | JudgmentPronounced | 60 | Calendar | true |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Judgment on Sunday 2026-12-06, 40 calendar days, extension on | Day 40 is Friday 2027-01-15 (judgment day not counted); `DueOn` = Saturday 2027-01-16 if the court calendar works Saturdays, else Sunday 2027-01-17 |
| Same judgment, Sunday 2027-01-17 entered as a provisional holiday, Saturday off | Stored `DueOn` = Sunday 2027-01-17 (the provisional day counts as working), `Provisional = true`; once the holiday is confirmed, an audited recompute may move it to Monday 2027-01-18 |
| No confirmed rule row for the proceeding type | `409 RULE_NOT_CONFIRMED`; the lawyer enters the deadline manually with its reference |
| Lawyer tries to mark `Filed` without a filing reference | `400 VALIDATION_FAILED` on `FilingRef` |
| Associate tries to waive | `403`; only a partner, with the client's instruction cited |
| `DueOn` ends with the deadline still `Open` | Job sets `Missed` at 00:05 Cairo the next day, alerts the managing partner; the record stays |
| Hearing yesterday with no outcome recorded | Escalation to the supervising partner; the matter shows "outcome missing" |
| User not on the matter reads its deadlines or roll | `404`; the daily roll lists only matters the user can open |
| Data at 100×: 80k open deadlines, ladder job every 5 minutes | Partial index `("InternalDueOn") WHERE "Status" = 'Open'`; one claim statement per run, `LIMIT 1000`; rule lookup by `(TenantId, ProceedingType, TriggerEvent, EffectiveFrom)` |
| Twice / parallel: two lawyers mark the same deadline filed | Guarded update: one `200`, the other `409 DEADLINE_NOT_OPEN` with the current status |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRule = { Days: number; DayType: "Calendar" | "Working"; ExtendIfLastDayOff: boolean }

export function ComputeDueOn(Rule: TRule, TriggerOn: string, Cal: TDayCalendar, AddedDays = 0) {
  const Total = Rule.Days + AddedDays
  if (!Number.isInteger(Total) || Total < 1 || Total > 366) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Days", Code: "out_of_range" }])
  const Firm = { ...Cal, Holidays: new Map([...Cal.Holidays].filter(([, IsProvisional]) => !IsProvisional)) }
  let Day = TriggerOn
  let Provisional = false
  for (let Left = Total, Scanned = 0; Left > 0; Scanned++) {
    if (Scanned > 3_660) throw new AppError("CALENDAR_HAS_NO_WORKING_DAYS", 409)
    Day = NextDay(Day)
    if (Rule.DayType === "Working" && Cal.Holidays.get(Day) === true) Provisional = true
    if (Rule.DayType === "Calendar" || IsWorkingDay(Firm, Day)) Left--
  }
  for (let Scanned = 0; Rule.ExtendIfLastDayOff && !IsWorkingDay(Firm, Day); Scanned++) {
    if (Scanned > 60) throw new AppError("CALENDAR_HAS_NO_WORKING_DAYS", 409)
    Day = NextDay(Day)
  }
  if (Rule.ExtendIfLastDayOff && Cal.Holidays.get(Day) === true) Provisional = true
  return { DueOn: Day, Provisional }
}

export async function MarkFiled(Ctx: TCtx, DeadlineId: string, Version: number, FilingRef: string, ReceiptFileId: string) {
  if (FilingRef.trim().length < 3 || FilingRef.length > 100) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "FilingRef", Code: "length" }])
  return db.transaction(async (Tx) => {
    const Rows = await Tx.update(Deadlines)
      .set({ Status: "Filed", FiledOn: sql`(now() AT TIME ZONE 'Africa/Cairo')::date`, FilingRef, ReceiptFileId, Version: sql`${Deadlines.Version} + 1` })
      .where(and(eq(Deadlines.TenantId, Ctx.TenantId), eq(Deadlines.Id, DeadlineId), eq(Deadlines.Status, "Open"), eq(Deadlines.Version, Version), CanAccessMatter(Ctx, Deadlines.MatterId)))
      .returning({ Id: Deadlines.Id })
    if (Rows.length === 0) {
      const [Current] = await Tx.select({ Status: Deadlines.Status }).from(Deadlines).where(and(eq(Deadlines.TenantId, Ctx.TenantId), eq(Deadlines.Id, DeadlineId), CanAccessMatter(Ctx, Deadlines.MatterId)))
      if (!Current) throw new AppError("DEADLINE_NOT_FOUND", 404)
      throw new AppError(Current.Status === "Open" ? "EDIT_CONFLICT" : "DEADLINE_NOT_OPEN", 409, Current)
    }
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Deadline.Filed", EntityType: "Deadline", EntityId: DeadlineId, Changes: { FilingRef } })
    return Rows[0]
  })
}
```

`TDayCalendar`, `IsWorkingDay` and `NextDay` are the court calendar module of `backend/data/working-days-holidays-calendar.md` (`Holidays` maps a date to its provisional flag; `Firm` drops the provisional ones, which the shared `AddWorkingDays` treats as days off, so legal deadlines do not call it); the court calendar is its own `WorkCalendars` row, kept by the firm. `CanAccessMatter` is the predicate of `case-management.md`. The receipt file is checked to belong to the same matter before the call.

Other stacks: the same pure function and stored `DueOn`; a court-rules engine bought in is fine if its output is stored and confirmed the same way.

## Verify

- [ ] `[M]` A deadline with no filing evidence cannot be closed; reminders continue until it is.
- [ ] `[M]` The day after `DueOn`, an open deadline is `Missed` and the managing partner was alerted once.
- [ ] `[S]` Unit tests: trigger day not counted; last day on a Friday extends to the next court working day; a provisional holiday on the last day returns that day with `Provisional`, not the day after.
- [ ] `[S]` A new rule row leaves existing deadlines unchanged.
- [ ] `[S]` A hearing without an outcome by 20:00 escalates.
- [ ] `[A]` The rule-change report lists open deadlines computed under the superseded row.

## Pitfalls

- **Deadline days hard-coded in code** → wrong after a law change and invisible to the lawyer → dated, confirmed rule rows with references.
- **Recomputing `DueOn` on read** → the date moves after a calendar edit → stored date, audited recompute.
- **Trusting a provisional Eid holiday** → filing a day late → provisional days count as working days.
- **Reminders the lawyer can dismiss** → silence before the worst failure → ladder until filed or waived by a partner.

## Related

`backend/data/working-days-holidays-calendar.md` · `backend/workflows/reminders-escalations.md` · `domains/legal/case-management.md` · `backend/data/effective-dating.md` · `backend/workflows/state-machines.md` · `backend/data/audit-log.md`
