# Follow-ups and reminders

- **Situation:** "remind me to call this customer Sunday at 11", follow-up tasks on leads and contacts, overdue lists, "التاسك متأخر", daily agenda per rep, reminders by notification or email, reps in different time zones.
- **Skip when:** reminders live in an external calendar (Google, Outlook) and we only create the event there.
- **Decision:** a follow-up is a task row with `DueAt timestamptz` computed from the rep's local date and time in their IANA zone (default `Africa/Cairo`), plus an optional all-day `DueDate date`; reminders are scheduled jobs keyed by `(TaskId, DueAt)`, so rescheduling cancels the old one and a retried job never reminds twice; "overdue" and "today" are queries in the viewer's zone. Field names and defaults below apply when the project has none; the owner's rules and existing code win. Tenant filter, idempotent jobs and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Tasks with a due date, an overdue list, no automatic reminders |
| Standard | Timed reminders by in-app and email or push, reschedule and snooze, daily agenda, overdue escalation |
| Advanced | Reps across several zones, recurring follow-ups, SLA rules that create follow-ups automatically, calendar sync |

## Rules

### Minimum — always, never cut

- `Tasks` carries `TenantId`, `AssigneeId`, `ContactId`/`LeadId`, `DueAt timestamptz` (timed) or `DueDate date` (all-day), `CompletedAt`, `Status`. Exactly one of `DueAt`/`DueDate` is set (`CHECK`).
- The client sends a local date and time plus the zone, or an ISO instant with offset; a bare `"2026-12-06 11:00"` with no zone → `400` (`backend/data/time-zones.md`).
- Overdue = not completed and `DueAt < now()`, or `DueDate < today` in the assignee's zone; an all-day task is not overdue until that day ends.
- The assignee must be an active member of the same tenant; another tenant's task, contact or user → `404`.
- The zone must be one of `Intl.supportedValuesOf("timeZone")` and `DueAt` within 2 years of now; anything else → `400`. Reminder jobs are enqueued after the transaction commits, never inside it.

### Standard — adds

- Reminder jobs are sent with `startAfter = DueAt - Lead` (default 15 minutes) and `singletonKey = Reminder:<TaskId>:<DueAt ISO>` on a queue created with `policy: "short"` (pg-boss deduplicates by key only on non-`standard` policies; `backend/reliability/background-jobs.md`). The handler reloads the task and sends only if it is still open and its `DueAt` equals the key's; otherwise it exits.
- Reschedule and snooze update `DueAt` and enqueue a new job; the old job finds a different `DueAt` and does nothing, so no cancel race matters.
- Delivery goes through the notification fan-out (`domains/messaging/notifications.md`) with dedupe key `Reminder:<TaskId>:<DueAt>`.
- Daily agenda: a per-zone schedule sends each rep their list at a local hour (default 08:30), computed per zone, not one UTC cron for everyone.
- Overdue escalation: a job notifies the manager once per task when a task is overdue by N hours (default 24), recorded in `EscalatedAt` so it is not repeated.
- Completing a task stores `CompletedAt` and `CompletedBy`; reopening clears them and logs an activity (`domains/crm/activities-timeline.md`).
- Reassigning a lead moves its open follow-ups to the new owner (`domains/crm/leads-pipeline.md`); their reminders follow because the handler reads the current assignee.
- The user's zone is a profile field; a change of zone keeps existing `DueAt` instants (the meeting time is fixed) and shows them in the new zone.

### Advanced — adds

- Recurring follow-ups store an RRULE and the zone; occurrences are generated ahead (`domains/booking/recurring.md`), so DST changes keep the local time.
- Rules ("no activity on a hot lead for 2 days") create follow-ups idempotently, keyed by `(LeadId, RuleId, Day)`.
- Two-way calendar sync with external ids and a sync token; our row is the source for fields we own.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rep in Cairo sets "Sunday 11:00"; manager in Dubai views it | Stored as 09:00Z (Cairo is UTC+2 in winter); Cairo sees 11:00, Dubai (UTC+4) sees 13:00 |
| All-day task due "today", it is 23:50 Cairo | Not overdue; at 00:00 Cairo it is overdue, regardless of UTC date |
| Task rescheduled from 11:00 to 15:00 after the 11:00 job was queued | 10:45 job sees `DueAt` changed and exits; only the 14:45 reminder is sent |
| Task completed before its reminder | Job sees `CompletedAt` and sends nothing |
| Task due in the past at creation ("log a missed call to do") | Allowed, shown overdue at once, no reminder job enqueued |
| Snooze 1 hour pressed three times quickly | Each sets `DueAt = now + 1h` from the server clock; one reminder for the final value |
| Assignee disabled with open follow-ups | Tasks stay open, flagged "assignee inactive", manager notified; reminders are not sent to a disabled user |
| Old tasks stored as midnight timestamps for all-day dates | Migration converts them to `DueDate` in the tenant zone; none shifts a day |
| Data at 100×: 200k open tasks, overdue badge on every page | Count via index `(TenantId, AssigneeId, Status, DueAt)` with a capped count (`99+`), or a cached counter updated by the jobs |
| Rep reschedules a task id from another tenant, or sends zone `"Mars/Base"` | `404 NOT_FOUND` (the update carries the tenant filter, so nothing changes); the bad zone → `400` before any write |
| Twice / parallel: the reminder job is retried after a timeout | Notification dedupe key `(TaskId, DueAt)` stops a second send |
| Twice / parallel: two people complete the same task | `UPDATE … WHERE "CompletedAt" IS NULL RETURNING`; the second gets `409 ALREADY_COMPLETED` or a no-op with the first's data |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ScheduleFollowUp(Db: TDb, Input: { TaskId: string; LocalDateTime: string; Zone: string }) {
  const DueAt = LocalToInstant(Input.LocalDateTime, Input.Zone)
  const Task = await Db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Tasks).set({ DueAt, DueDate: null })
      .where(and(eq(Tasks.Id, Input.TaskId), ForTenant(Tasks), isNull(Tasks.CompletedAt)))
      .returning()
    if (!Row) throw new AppError("NOT_FOUND", 404)
    return Row
  })
  if (DueAt > new Date()) {
    await Boss.send("FollowUpReminder", { TaskId: Task.Id, TenantId: Task.TenantId, DueAt: DueAt.toISOString() }, {
      startAfter: new Date(DueAt.getTime() - 15 * 60_000),
      singletonKey: `Reminder:${Task.Id}:${DueAt.toISOString()}`,
    })
  }
  return Task
}

export async function FollowUpReminder(Job: { data: { TaskId: string; TenantId: string; DueAt: string } }) {
  const Task = await LoadTask(Job.data.TenantId, Job.data.TaskId)
  if (!Task || Task.CompletedAt || Task.DueAt?.toISOString() !== Job.data.DueAt) return
  await Notify(Task.TenantId, Task.AssigneeId, { Category: "followup", DedupeKey: `Reminder:${Task.Id}:${Job.data.DueAt}` })
}
```

The job is sent after commit: a reminder due within 15 minutes runs at once, and enqueued inside the transaction it would read the old `DueAt` and exit, losing the reminder. `LocalToInstant` uses the project's date library with IANA zones (`Temporal` or `date-fns-tz`), never a fixed `+02:00`.

## Verify

- [ ] `[M]` An all-day task due today is not overdue at 23:50 Cairo and is at 00:01.
- [ ] `[S]` Reschedule twice before the first reminder: exactly one reminder, at the last time.
- [ ] `[S]` Running the reminder handler twice for the same job sends one notification.
- [ ] `[A]` A weekly follow-up at 11:00 local stays at 11:00 local across a DST change.

## Pitfalls

- **Server-zone `new Date("2026-12-06 11:00")`** → reminders off by hours in production → explicit zone.
- **Cancelling old jobs on reschedule** → race with a job already running → handler compares `DueAt`.
- **All-day tasks as midnight UTC** → due a day early in Cairo → `date` column.

## Related

`backend/data/time-zones.md` · `backend/reliability/background-jobs.md` · `domains/messaging/notifications.md` · `domains/crm/activities-timeline.md` · `domains/booking/recurring.md`
