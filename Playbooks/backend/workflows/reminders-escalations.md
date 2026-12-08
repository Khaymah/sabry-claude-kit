# Reminders and escalations

- **Situation:** "remind the assignee a day before the due date", "if nobody acts within 4 hours tell the team lead, after 8 hours the manager", "الطلب متأخر ومحدش رد", tickets, tasks, purchase requests or complaints that sit untouched, reminders that keep arriving after the task was closed, three reminders at once after the server was down.
- **Skip when:** appointment reminders and confirmations (`domains/booking/reminders-confirmations.md`), a rep's own follow-up reminders (`domains/crm/follow-ups.md`), or the delivery mechanics only (`domains/messaging/notifications.md`). Computing the due time in business hours, pauses and breach: `backend/workflows/sla-timers.md`.
- **Decision:** a reminder or escalation is a step of a per-tenant ladder (`OffsetMinutes` relative to the record's stored `DueAt`, an `Action` and a `Target`); a minute job claims due steps by inserting `EscalationEvents` rows unique on `(TenantId, EntityType, EntityId, StepNo, ForDueAt)` and acts only while the record is still open with the same `DueAt`, so a moved due date re-keys the ladder and a closed record needs no clean-up. Offsets, targets and codes are defaults when the project has none, and the owner's or project's existing ones win; claim-once, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One reminder before the due time to the assignee |
| Standard | A ladder: reminders, then escalation to the lead and the manager; per-tenant policies |
| Advanced | Escalation that also reassigns or raises priority, per-priority ladders, escalation reports and SLA penalties |

## Rules

### Minimum — always, never cut

- The record stores `DueAt timestamptz`; reminder times are derived from it, never from `CreatedAt + n` computed again at send time.
- Sending is claim-then-send: insert the event row (`ON CONFLICT DO NOTHING RETURNING`) and enqueue the notification in the same transaction (`EnqueueMany`, `backend/reliability/background-jobs.md`); the provider call runs after commit.
- The send job re-reads the record with the tenant filter and sends only if it is still open, not deleted, and its `DueAt` equals the claimed `ForDueAt`.
- The target is resolved when the step fires (assignee, assignee's manager, team lead, a role), always inside the record's tenant; an inactive or missing target falls through to the next step's target, never to nobody.
- Policy input is validated at the edge: at most 10 steps, `OffsetMinutes` between −43,200 and +43,200 (±30 days), targets from a fixed enum or an id loaded with the tenant filter.

### Standard — adds

- `EscalationLevel` on the record rises with `GREATEST` when a step fires and resets to 0 only when an authorised user changes `DueAt`; lists filter "escalated" on it.
- Catch-up after downtime fires only the highest due step per record; lower steps are never sent late in a burst.
- Moving a due date is its own permission (`Tasks.ChangeDue`), audited (`backend/data/audit-log.md`); an assignee cannot postpone their own escalation unless the owner allows it.
- When the escalation target is the assignee themself (a manager assigned to their own task), the step goes one level up.
- Reminders to people respect working hours and quiet hours (`backend/workflows/notification-preferences.md`): a 02:00 reminder waits for 09:00 Cairo; escalations of urgent priority do not wait.
- Offsets in business minutes use the same calendar as `backend/workflows/sla-timers.md`.

### Advanced — adds

- Step actions beyond notify: raise priority, reassign through the guarded assignment function, add a watcher; each is idempotent per event row.
- Escalation reports read `EscalationEvents` (who was escalated, how often, how fast it was handled after).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Task closed at 09:58, reminder step due at 10:00 | The job's query requires an open status, so nothing is claimed; a step claimed at 09:59 is dropped by the send job's re-check |
| Due date moved from Monday to Thursday after the 1-day reminder went | `ForDueAt` changes, so the ladder starts again for Thursday; `EscalationLevel` reset to 0; the old event row stays as history |
| Worker down 3 hours; steps 1, 2 and 3 of one task all became due | One event for step 3 only; steps 1 and 2 are never sent |
| Escalation target is the manager, and the assignee has no manager | Falls through to the next step's target or the tenant's fallback role; never dropped silently |
| Reminder due at 02:00 Cairo for a normal-priority task | Deferred to the next working-hours start; urgent escalations send at once |
| Owner wants "remind every day until done" on a task overdue for 60 days | Repeats are ladder steps (+1 day, +2 days, …), capped by the 10-step limit; after the last step nothing more is sent and the task stays in the overdue list |
| Policy saved with a `Target` user id from another tenant, or 50 steps | `400 VALIDATION_FAILED`; nothing saved |
| Policy edited while 2,000 tasks are mid-ladder | Steps not yet fired use the new offsets from the next run; fired steps are not repeated (keys use `StepNo`) |
| Data at 100×: 2M open tasks, job every minute | Partial index `("EscalationPolicyId", "DueAt") WHERE` open and not deleted; per step a range scan on `DueAt`, `LIMIT 1000` per run; claims, level bump and enqueue in one statement plus one batch insert |
| Twice / parallel: two job instances run the same minute | The unique `(TenantId, EntityType, EntityId, StepNo, ForDueAt)` lets one insert win; the other claims nothing and sends nothing |

## Example — Standard, Bun + Drizzle

```ts
export async function RunEscalations(Now: Date) {
  const At = Now.toISOString()
  await Db.transaction(async (Tx) => {
    const Claimed = await Tx.execute<{ TenantId: string; EntityId: string; StepNo: number; Action: string; Target: string; ForDueAt: string }>(sql`
      WITH Due AS (
        SELECT DISTINCT ON (T."Id") T."TenantId", T."Id", T."DueAt", S."StepNo", S."Action", S."Target"
        FROM "EscalationSteps" S
        JOIN "Tasks" T ON T."EscalationPolicyId" = S."PolicyId" AND T."TenantId" = S."TenantId"
        WHERE T."Status" IN ('Open', 'InProgress') AND T."IsDeleted" = false
          AND T."DueAt" <= ${At}::timestamptz - make_interval(mins => S."OffsetMinutes")
          AND S."StepNo" > T."EscalationLevel"
        ORDER BY T."Id", S."StepNo" DESC
        LIMIT 1000),
      Claimed AS (
        INSERT INTO "EscalationEvents" ("TenantId", "EntityType", "EntityId", "StepNo", "ForDueAt", "Action", "FiredAt")
        SELECT "TenantId", 'Task', "Id", "StepNo", "DueAt", "Action", ${At}::timestamptz FROM Due
        ON CONFLICT DO NOTHING
        RETURNING "TenantId", "EntityId", "StepNo", "Action", "ForDueAt"),
      Bumped AS (
        UPDATE "Tasks" T SET "EscalationLevel" = GREATEST(T."EscalationLevel", D."StepNo")
        FROM Due D WHERE T."TenantId" = D."TenantId" AND T."Id" = D."Id")
      SELECT C.*, D."Target" FROM Claimed C JOIN Due D ON D."TenantId" = C."TenantId" AND D."Id" = C."EntityId"`)
    const ByTenant = Map.groupBy(Claimed, (R) => R.TenantId)
    for (const [TenantId, Rows] of ByTenant) {
      await EnqueueMany(Tx, TenantId, Rows.map((R) => ({
        Name: "Escalation.Send",
        Data: { TaskId: R.EntityId, StepNo: R.StepNo, Action: R.Action, Target: R.Target, ForDueAt: R.ForDueAt },
        DedupeKey: `Escalation:${R.EntityId}:${R.StepNo}:${R.ForDueAt}`,
      })))
    }
  })
}
```

`EscalationEvents` has a unique index on `("TenantId", "EntityType", "EntityId", "StepNo", "ForDueAt")`; `ON CONFLICT DO NOTHING` without a target covers it. The `Escalation.Send` handler loads the task with `TenantId` and `IsDeleted = false`, returns if the status is closed or `"DueAt" <> ${ForDueAt}::timestamptz` (compared in SQL on the raw string, which keeps the microseconds a JS `Date` would drop), resolves the target inside the tenant, and hands the message to the notifications fan-out. `ChangeDue` sets `EscalationLevel = 0` in the same update as the new `DueAt`. The level is bumped from `Due`, not `Claimed`, so a step whose event row already exists (due date moved and moved back) is skipped instead of being picked again every run. `Now` goes in as an ISO string with `::timestamptz` (the postgres driver rejects a `Date` in a raw `sql` template). `Map.groupBy` needs Bun 1.1+ or Node 21+. The `LIMIT` bounds one run; a run that hits it re-runs at once.

Other stacks: the same `INSERT … SELECT … ON CONFLICT DO NOTHING` claim in any SQL client; Laravel scheduler `->everyMinute()->onOneServer()` around it.

## Verify

- [ ] `[M]` Closing a task one second before its reminder sends nothing.
- [ ] `[M]` Two job runs in parallel produce one event row and one notification per step.
- [ ] `[S]` With the worker stopped past three steps, only the highest step fires on restart.
- [ ] `[S]` Moving `DueAt` resets the level and the ladder fires again for the new date.
- [ ] `[S]` A normal reminder due at 02:00 Cairo is delivered at 09:00.
- [ ] `[A]` A reassign action fired twice for the same event row reassigns once.

## Pitfalls

- **Scheduling one delayed job per step at create time** → moved due dates and closed tasks keep old jobs firing → claim by query from the stored `DueAt`.
- **"Already sent" as a boolean on the task** → a moved due date never reminds again, or two workers both send → event rows keyed by `ForDueAt`.
- **Resolving the manager at policy save** → people leave and escalations go to ex-employees → resolve when the step fires.
- **Catch-up that sends every missed step** → three messages in one second → highest due step only.

## Related

`backend/workflows/sla-timers.md` · `backend/workflows/scheduled-jobs.md` · `backend/workflows/approvals.md` · `domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `backend/reliability/background-jobs.md`
