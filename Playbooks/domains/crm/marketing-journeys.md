# Marketing journeys (automations)

- **Situation:** "لما ليد جديدة تيجي ابعتله واتساب ترحيب، وبعد يومين ايميل، ولو ما ردش يتعمل تاسك للسيلز", drip sequences, onboarding series, abandoned quote follow-ups, win-back after 60 days, "the customer got the same message twice", "he bought and kept receiving offers", editing a journey while thousands are inside it, messages at 3 a.m.
- **Skip when:** one-off sends to a segment (`domains/crm/email-campaigns.md`), a rep's own reminders (`domains/crm/follow-ups.md`), or a marketing tool (HubSpot, Klaviyo) owns automation and we only sync contacts.
- **Decision:** a journey is a validated, versioned step graph (trigger, wait, condition, send, task, exit) frozen at publish; each contact gets at most one active `JourneyEnrollments` row per journey (partial unique), pinned to the version it entered, and a minute scheduler claims due enrollments with `FOR UPDATE SKIP LOCKED` and runs one step each, recording every step once by `(TenantId, EnrollmentId, StepKey)`; sends are queued with that key as dedupe key and re-check consent, quiet hours and a cross-channel frequency cap at send time; reaching the goal or withdrawing consent exits at once. Names, caps and windows are defaults when the project has none; the owner's rules win. Tenant filter, consent at send, one step run per key and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One welcome sequence on lead creation: fixed steps, waits and sends |
| Standard | Several journeys, conditions, goals and exits, versions, quiet hours, frequency cap, tasks for reps |
| Advanced | Hundreds of thousands of enrollments, A/B branches, re-entry rules, journey analytics per step |

## Rules

### Minimum — always, never cut

- `JourneyVersions(TenantId, JourneyId, VersionNo, Steps jsonb, PublishedAt)` is immutable after publish; editing creates a new draft version.
- `JourneyEnrollments(TenantId, Id, JourneyId, VersionId, ContactId, Status, StepKey, NextStepAt, DeferCount, EnrolledAt, ExitReason)` with partial unique `(TenantId, JourneyId, ContactId) WHERE "Status" = 'Active'`; triggers insert with `ON CONFLICT DO NOTHING`, so a repeated trigger never enrolls twice.
- Steps are validated at publish: known types only, at most 50 steps, a graph with no cycles where every path ends, waits from 1 minute to 90 days, templates that exist and (for WhatsApp) are approved, conditions over the allow-listed fields of `domains/crm/customer-segments.md` → else `400 VALIDATION_FAILED` with the step key in `Details`.
- Every send step checks marketing consent for the identifier and channel at send time (`domains/crm/consent-unsubscribes.md`); no consent → the step is recorded `Skipped` and the journey continues or exits per the step's setting.
- Every query, job and step carries `TenantId`; a journey never reads another tenant's contacts, templates or fields.

### Standard — adds

- Scheduler each minute: claim up to 500 enrollments `WHERE "Status" = 'Active' AND "NextStepAt" <= now()` with `FOR UPDATE SKIP LOCKED`, run one step each, insert `JourneyStepRuns(TenantId, EnrollmentId, StepKey)` unique on those three, then set the next `StepKey` and `NextStepAt` in the same transaction; provider calls happen after commit in the send jobs.
- Send steps enqueue a message with `DedupeKey = Journey:<EnrollmentId>:<StepKey>` (`backend/reliability/background-jobs.md`), so a scheduler retry never sends twice.
- Waits are computed in the tenant zone ("2 days, then at 10:00") with `backend/data/time-zones.md`, so DST and day boundaries keep the local time.
- Quiet hours and the marketing window are those of `domains/messaging/consent-quiet-hours.md` (`EarliestSend`, default window 10:00–21:00 in the recipient's zone, else the tenant's, else Cairo); a marketing send outside them is deferred to the next allowed instant; utility messages are not deferred.
- Frequency cap: at most N marketing messages per contact per channel in 7 days across journeys and campaigns (default 3), counted from the sent-message log on `(TenantId, IdentifierValue, Channel, SentAt)`; over the cap → deferred to the next day, at most twice, then `Skipped`.
- Goals: a goal event (deal won, order paid, ticket opened) exits the contact's active enrollments in journeys with that goal by one conditional update `WHERE "Status" = 'Active'`; a consent withdrawal exits marketing journeys whose sends use that channel.
- Published changes apply to new enrollments; active ones stay on their version. Archiving a journey stops new enrollments; pausing stops the scheduler for it (the claim joins `Journeys` and skips paused ones) and keeps `NextStepAt`; on resume, sends more than 24 h late are `Skipped` as stale, waits continue.
- Re-entry: after exit or completion, a contact may enter again only after the journey's `ReentryDays` (default never).
- Contact merge (`domains/crm/contacts-dedup.md`): the loser's active enrollment moves to the survivor only if the survivor has none in that journey, otherwise it exits with `merged`.
- Task steps create follow-ups for the contact's owner (`domains/crm/follow-ups.md`) keyed by `(EnrollmentId, StepKey)`.

### Advanced — adds

- A/B split steps assign by a hash of the enrollment id (stable on retry), with per-branch stats.
- Step analytics (entered, sent, skipped, goal reached) from `JourneyStepRuns` and send rows, never from counters.
- Enrollment backfill for an existing segment runs in batches with the same insert, throttled.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The "lead created" trigger fires twice for one lead | Second insert hits the partial unique index; one enrollment |
| Scheduler crashes after recording the step run but before the send job ran | The outbox row committed with the step; the send job runs on restart; the dedupe key stops a duplicate |
| Customer pays the order while waiting between step 2 and 3 | Goal exit sets `Exited` with `goal_reached`; step 3 never runs |
| Customer replies "الغاء" on WhatsApp | Consent withdrawn; marketing journeys using WhatsApp exit; a queued message is cancelled by the consent rule |
| Admin edits the journey while 40k contacts are inside | A new version; the 40k continue on the old version; new entrants use the new one |
| A send step comes due at 02:00 Cairo | Deferred to 10:00 local (start of the default marketing window); recorded with the deferral |
| Contact already got 3 offers this week from campaigns | The journey send is deferred to the next day, then skipped after two deferrals |
| Journey graph with a loop (step 4 goes back to step 2) or 51 steps | `400 VALIDATION_FAILED` at publish naming the step; the version stays draft |
| A condition references another tenant's template or a field outside the allow-list | `400 VALIDATION_FAILED`; another tenant's template id behaves as unknown |
| Data at 100×: 2M active enrollments, 30k due per minute | Partial index `("NextStepAt") WHERE "Status" = 'Active'`; many workers claim batches of 500 with `SKIP LOCKED`; step runs of finished enrollments deleted by retention in batches (not partitioned: the unique key would have to include the partition column) |
| Twice / parallel: two scheduler instances claim at the same moment | `SKIP LOCKED` gives each enrollment to one worker; `JourneyStepRuns` unique makes any repeat a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RunDueEnrollments(Now: Date) {
  await db.transaction(async (Tx) => {
    const Rows = await Tx.select({ E: JourneyEnrollments }).from(JourneyEnrollments)
      .innerJoin(Journeys, and(eq(Journeys.TenantId, JourneyEnrollments.TenantId), eq(Journeys.Id, JourneyEnrollments.JourneyId), eq(Journeys.Status, "Live")))
      .where(and(eq(JourneyEnrollments.Status, "Active"), lte(JourneyEnrollments.NextStepAt, Now)))
      .orderBy(JourneyEnrollments.NextStepAt).limit(500).for("update", { of: JourneyEnrollments, skipLocked: true })
    for (const { E } of Rows) {
      const Version = await LoadVersion(Tx, E.TenantId, E.VersionId)
      const Step = Version.Steps[E.StepKey]
      const Where = and(eq(JourneyEnrollments.TenantId, E.TenantId), eq(JourneyEnrollments.Id, E.Id), eq(JourneyEnrollments.Status, "Active"))
      const DeferTo = E.DeferCount < 2 ? await DeferralFor(Tx, E, Step, Now) : null
      if (DeferTo) {
        await Tx.update(JourneyEnrollments).set({ NextStepAt: DeferTo, DeferCount: E.DeferCount + 1 }).where(Where)
        continue
      }
      const [Run] = await Tx.insert(JourneyStepRuns).values({ TenantId: E.TenantId, EnrollmentId: E.Id, StepKey: E.StepKey, RanAt: Now })
        .onConflictDoNothing({ target: [JourneyStepRuns.TenantId, JourneyStepRuns.EnrollmentId, JourneyStepRuns.StepKey] }).returning({ Id: JourneyStepRuns.Id })
      const Result = Run ? await ExecuteStep(Tx, E, Step, Now) : { Next: Step.Next ?? null, At: Now }
      await Tx.update(JourneyEnrollments)
        .set(Result.Next === null ? { Status: "Completed", NextStepAt: null } : { StepKey: Result.Next, NextStepAt: Result.At, DeferCount: 0 })
        .where(Where)
    }
  })
}
```

`DeferralFor` returns the next allowed time (`EarliestSend`) when a send step falls outside the window or over the frequency cap, else null; after two deferrals the step runs and its send is recorded `Skipped` if still not allowed. `ExecuteStep` is pure database work: a wait returns the next local time, a condition evaluates the compiled rule for this contact, a send calls `EnqueueMany(Tx, TenantId, [{ Name: "Journey.Send", Data, DedupeKey: \`Journey:${E.Id}:${E.StepKey}\` }])`. Consent, quiet hours and the cap are checked again inside `Journey.Send` just before the provider call. Versions are cached per process, so the loop does no network I/O inside the transaction.

## Verify

- [ ] `[M]` Firing the trigger 5 times for one contact creates one enrollment.
- [ ] `[M]` A contact without marketing consent gets no message; the run shows `Skipped`.
- [ ] `[S]` Killing the scheduler mid-batch and restarting sends each step once.
- [ ] `[S]` A goal reached between two steps stops the next one.
- [ ] `[S]` A send due at 02:00 Cairo goes out at 10:00 local, in summer and winter.
- [ ] `[A]` A/B assignment for an enrollment is identical across retries.

## Pitfalls

- **Editing the live step list in place** → enrolled contacts jump to steps that no longer exist → immutable versions.
- **One job per contact scheduled far in the future with no state row** → pauses, goals and edits cannot reach them → enrollment rows with `NextStepAt`.
- **Consent checked when the contact entered** → opt-outs keep receiving the series → check at every send.
- **No cap across journeys and campaigns** → five automations hit one customer on the same day → shared frequency cap.

## Related

`domains/crm/email-campaigns.md` · `domains/crm/consent-unsubscribes.md` · `domains/crm/customer-segments.md` · `domains/crm/follow-ups.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md`
