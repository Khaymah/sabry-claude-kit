# Lifecycle messaging (journeys)

- **Situation:** a welcome series after signup, tips on day 1, 3 and 7, "you haven't finished setup", trial-ending reminders, a nudge after the first order, "the customer paid and still got 'complete your purchase'", three automated emails on the same day, journeys edited while thousands of people are inside them, messages arriving at 3 a.m.
- **Skip when:** a marketing automation tool (Customer.io, Braze, Klaviyo) runs the journeys from events we send it; one-off campaigns (`domains/crm/email-campaigns.md`); cart reminders (`domains/commerce/abandoned-cart-recovery.md`); lapsed customers (`domains/growth/win-back.md`).
- **Decision:** a journey is a versioned definition in code (trigger, steps with delays and local send times, exit conditions, re-entry rule); entering creates a `JourneyEnrollments` row (one active per subject and journey, by a partial unique index) holding its version, step and `NextStepAt`; a runner claims due rows with `FOR UPDATE SKIP LOCKED`, re-checks the exit conditions against current data, takes a per-subject marketing frequency cap with a capped upsert, writes the step's message with `DedupeKey` `Journey:<EnrollmentId>:<Step>` through the outbox and advances the row in the same transaction. Delays, caps and re-entry periods are defaults when the project has none; the owner's journeys and copy win. Exit re-checks at send time, the frequency cap, consent for marketing steps and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One welcome series of 2–3 emails with an exit when the user activates |
| Standard | Several journeys, several channels, frequency caps across journeys, local send times |
| Advanced | Tenant-built journeys, branching on behaviour, holdout groups to measure lift |

## Rules

### Minimum — always, never cut

- Journeys are code: `{ Key, Version, Trigger, Stream, Steps: [{ Kind, AfterHours, AtLocal? }], ExitWhen, ReEntryDays }`; each step's `Kind` is a message kind of `domains/messaging/transactional-vs-marketing.md`, so its stream, consent and quiet-hour rules come with it.
- Enrolment is written by the trigger's outbox handler: `INSERT … ON CONFLICT DO NOTHING` on the partial unique index `(TenantId, SubjectId, JourneyKey) WHERE "Status" = 'Active'`; a replayed trigger enrols nobody twice.
- The runner re-evaluates `ExitWhen` from business tables right before each step (paid, activated, unsubscribed, deleted); an exited enrolment sends nothing more.
- Each step's message is inserted with `DedupeKey` `Journey:<EnrollmentId>:<Step>`, and the step advance is in the same transaction, so a crash or retry never sends a step twice or skips one.
- Every query and update filters by `TenantId`; the subject comes from the trigger event's tenant, never from a payload field.

### Standard — adds

- Frequency cap for marketing kinds across all journeys and campaigns: default at most 1 per local day and 3 per local week per subject, taken with capped upserts on `MarketingCaps(TenantId, SubjectId, Window)` (the `Take` pattern of `security/sms-pumping-otp-fraud.md`); a capped step moves its `NextStepAt` to the next local day instead of being dropped, unless its `NotAfter` passed.
- Transactional lifecycle steps (trial ends in 3 days, invoice due) are not capped and need no marketing consent; they still skip quiet hours if not urgent.
- Send times: `AfterHours` from enrolment, or "day N at 10:00 local" computed in the subject's zone with `AtLocal` and checked with `EarliestSend` (`domains/messaging/consent-quiet-hours.md`), so a 72-hour delay never lands at 03:00.
- Versioning: an enrolment runs the version it entered with; editing a journey ships a new version for new enrolments; an old version stays in code until no active enrolment uses it.
- Catch-up after downtime: an enrolment sends at most one step per runner pass and the next step is re-spaced from now, so nobody gets three messages at once after an outage.
- Re-entry: `ReEntryDays` null means once ever; otherwise a new enrolment is allowed only if the last one ended (`EndedAt`, set on `Completed` or `Exited`) more than that many days ago, checked in the insert's `WHERE NOT EXISTS (… AND ($Since IS NULL OR "Status" = 'Active' OR "EndedAt" > $Since))`, with `$Since` passed as `toISOString()` and `::timestamptz`; two parallel enrolments still meet the partial unique index.

### Advanced — adds

- Holdout: a stable 10% of subjects (hash of journey key and subject id, as in `domains/growth/experiments-ab-tests.md`) are enrolled but receive nothing, so lift is measured against them from business tables.
- Branching steps (`If opened step 1 then … else …`) read stored delivery and click facts, never live provider calls.
- Tenant-built journeys use the same tables with `TenantId`, templates from `domains/messaging/templates-localisation.md`, and a per-tenant cap on active journeys.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User pays after step 1 of "finish your purchase" | Before step 2 the runner sees the paid order, marks the enrolment `Exited` (`Converted`); nothing more is sent |
| Signup event delivered twice | The partial unique index allows one active enrolment; the second insert does nothing |
| User qualifies for three marketing journeys on the same day | The daily cap lets one step through; the other two move to the next local day, in order |
| Step computed for 03:10 Cairo | Moved to 10:00 local by the send window; the following steps keep their spacing from the actual send |
| Journey edited (a step removed) while 10,000 users are inside | They finish version 3 as written; new enrolments run version 4 |
| Runner was down for 6 hours | Each overdue enrolment sends one step on the next pass; the next step is scheduled from now, not from the missed time |
| User unsubscribes from marketing | Marketing steps exit the enrolment with `Unsubscribed`; transactional lifecycle messages continue |
| User deleted or anonymised | Enrolment `Exited` with `Deleted`; no message |
| Trigger event for tenant A carries a `UserId` from tenant B | The handler loads the user with tenant A's filter, finds none, enrols nobody |
| Data at 100×: 2M active enrolments, 50,000 due per minute at peaks | Partial index `(NextStepAt) WHERE "Status" = 'Active'`; claims of 500 with `SKIP LOCKED` across several workers; one cap upsert and one outbox insert per step |
| Twice / parallel: two runners pick the same due enrolment | `FOR UPDATE SKIP LOCKED`: one claims it, the other skips; the step's `DedupeKey` backs it up |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Journeys = {
  Welcome: {
    Version: 3, Trigger: "TenantSignedUp", ReEntryDays: null,
    Steps: [{ Kind: "WelcomeTips1", AfterHours: 1 }, { Kind: "WelcomeTips2", AfterHours: 48, AtLocal: "10:00" }, { Kind: "WelcomeTips3", AfterHours: 120, AtLocal: "10:00" }],
  },
} as const satisfies Record<string, TJourney>

async function TakeCap(Tx: TTx, TenantId: string, SubjectId: string, Window: string, Cap: number) {
  const Rows = await Tx.insert(MarketingCaps).values({ TenantId, SubjectId, Window, Count: 1 })
    .onConflictDoUpdate({ target: [MarketingCaps.TenantId, MarketingCaps.SubjectId, MarketingCaps.Window], set: { Count: sql`${MarketingCaps.Count} + 1` }, setWhere: sql`${MarketingCaps.Count} < ${Cap}` })
    .returning({ Count: MarketingCaps.Count })
  return Rows.length === 1
}

export async function RunDueSteps(Now: Date) {
  await Db.transaction(async (Tx) => {
    const Due = await Tx.select().from(JourneyEnrollments)
      .where(and(eq(JourneyEnrollments.Status, "Active"), lte(JourneyEnrollments.NextStepAt, Now)))
      .orderBy(JourneyEnrollments.NextStepAt).limit(500).for("update", { skipLocked: true })
    for (const E of Due) {
      const InRow = and(eq(JourneyEnrollments.TenantId, E.TenantId), eq(JourneyEnrollments.Id, E.Id))
      const Exit = await ExitReason(Tx, E)
      if (Exit) { await Tx.update(JourneyEnrollments).set({ Status: "Exited", ExitReason: Exit, EndedAt: Now }).where(InRow); continue }
      const Def = JourneyVersion(E.JourneyKey, E.Version)
      const Step = Def.Steps[E.Step]
      const Subject = await LoadSubject(Tx, E.TenantId, E.SubjectId)
      const Local = LocalParts(Now, Subject.TimeZone)
      if (MessageKinds[Step.Kind].Stream === "Marketing") {
        const Ok = await TakeCap(Tx, E.TenantId, E.SubjectId, `Day:${Local.Day}`, 1) && await TakeCap(Tx, E.TenantId, E.SubjectId, `Week:${IsoWeek(Local.Day)}`, 3)
        if (!Ok) { await Tx.update(JourneyEnrollments).set({ NextStepAt: AtLocal(NextLocalDay(Local.Day), "10:00", Subject.TimeZone) }).where(InRow); continue }
      }
      await EnqueueMany(Tx, E.TenantId, [{ Name: "SendLifecycleMessage", Data: { SubjectId: E.SubjectId, Kind: Step.Kind }, DedupeKey: `Journey:${E.Id}:${E.Step}` }])
      const Next = Def.Steps[E.Step + 1]
      await Tx.update(JourneyEnrollments).set(Next
        ? { Step: E.Step + 1, NextStepAt: ScheduleStep(Now, Next.AfterHours - Step.AfterHours, Next.AtLocal, Subject.TimeZone) }
        : { Status: "Completed", EndedAt: Now }).where(InRow)
    }
  })
}
```

The runner is a system job over all tenants under the worker role; every statement after the claim uses the row's `TenantId`. The day cap is taken before the week cap; if the week cap is full, the day's count stays taken, which only means no other marketing reaches that subject that day either. `ScheduleStep` adds the gap from the step's actual send time and applies `AtLocal` and the send window. `LocalParts` and `AtLocal` are the helpers of `domains/messaging/consent-quiet-hours.md`. Marketing steps still pass `MarketingGate` in `SendLifecycleMessage`; `EnqueueMany` adds `TenantId` to the job data. The capped upsert and the re-entry insert were run on PostgreSQL 16: a day cap of 1 refuses the second take; a completed enrolment blocks re-entry when `ReEntryDays` is null and allows it after the period.

## Verify

- [ ] `[M]` Paying between steps stops the journey before the next step.
- [ ] `[M]` Replaying the trigger creates one enrolment; killing the runner mid-batch sends no step twice.
- [ ] `[S]` Three journeys due the same day send one marketing message that day and the rest on later days.
- [ ] `[S]` A step whose delay lands at 03:00 Cairo is sent at 10:00 local.
- [ ] `[S]` After 6 hours of runner downtime, no subject receives more than one step per pass.
- [ ] `[A]` Holdout subjects receive nothing and lift is reported from orders.

## Pitfalls

- **Scheduling every step as a delayed job at enrolment** → steps fire after the user converted or unsubscribed → one row, re-checked before each step.
- **No cap across journeys** → a new user gets five emails on day one → shared marketing cap.
- **Editing steps in place** → people in the middle skip or repeat steps → versions.
- **Catch-up after an outage sends every missed step** → bursts of messages → one step per pass, re-spaced.

## Related

`domains/messaging/notifications.md` · `domains/messaging/transactional-vs-marketing.md` · `domains/messaging/consent-quiet-hours.md` · `domains/growth/activation-checklists.md` · `domains/growth/win-back.md` · `domains/saas/trials.md` · `backend/reliability/background-jobs.md`
