# Personal-data breach response

- **Situation:** customer data reached someone it should not (another tenant saw it, a bucket or backup was public, a laptop with exports was stolen, a database dump leaked, an attacker read records), "do we have to tell the regulator or the customers?", "how many people are affected?", the client's lawyer asks for a breach report.
- **Skip when:** the incident exposed no personal data (an outage, a double charge without data exposure): `practices/incident-postmortem.md` alone. That playbook stays the base (owner, severity, mitigation, evidence, postmortem); this file adds the personal-data track.
- **Decision:** a suspected breach opens a `BreachRecords` row at detection time, which starts the notification clock from `LegalRules`; one owner contains first (revoke, rotate, close the hole), preserves evidence read-only, scopes the affected tenants, people and fields by queries saved with the record, and decides each notification with the lawyer: tenant controllers first when we are the processor, then the regulator and individuals as counsel directs, each sent once through idempotent jobs and logged. Templates and field names are defaults when the project has none; the clock from detection, evidence before cleanup, and per-tenant scoping of notifications stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any product with personal data: the record and clock, containment steps, evidence, a scoping query, lawyer contact on file |
| Standard | Paying clients or B2B: affected-subject table, tenant notification first, templated notices, forced resets, rehearsal once a year |
| Advanced | Regulated data or large user base: on-call legal contact, pre-approved regulator template, breach drill twice a year, evidence chain of custody |

## Rules

### Minimum — always, never cut

- Detection opens `BreachRecords` with `DetectedAt` (UTC), who detected it, how, and the suspected data. "Detected" means when anyone on our side had reasonable grounds, not when the investigation confirmed it.
- Deadlines (`Breach.NotifyRegulatorHours`, `Breach.NotifySubjectsDays`, the contract's hours to tell a client) are read from `LegalRules` and contracts at `DetectedAt` and shown on the record as absolute times in UTC and Cairo (`security/privacy-law-egypt.md`).
- Contain before investigating: disable the endpoint or feature (`backend/reliability/kill-switches.md`), make the bucket private, revoke the leaked key or session, rotate every secret the attacker could have seen (`security/secret-rotation-runbook.md`).
- Preserve evidence before cleanup: export logs for the window, snapshot the server or bucket listing, record SHA-256 of each evidence file, store them read-only with restricted access (`practices/incident-postmortem.md`).
- Scope by query, not by guess: which tenants, which people, which fields, which time window. Save every query with the record so the numbers can be reproduced. When logs cannot rule access out, count it as accessed.
- Talk to the lawyer the same day; no public statement, regulator contact or customer message goes out without them.
- Communications about the breach stay out of channels the attacker might read when compromise is ongoing.

### Standard — adds

- Affected people go to `BreachAffected (BreachId, TenantId, SubjectType, SubjectId, Fields)`, filled by the scoping queries; notifications and counts come from this table, never from a spreadsheet.
- When we are the processor, each affected tenant (controller) is told first, within the contract's time, with only its own affected subjects and fields; the tenant decides its own notifications, and we supply the data.
- Notices to individuals use templates the lawyer approved: what happened, which data, what we did, what they should do (reset password, watch for calls asking for OTPs), and a contact. Arabic and English, sent once per subject through the outbox with a `DedupeKey` of breach and subject.
- Forced protective actions for affected accounts: revoke sessions, require a password reset where credentials or tokens were exposed, re-verify phone for OTP flows (`backend/auth/sessions.md`).
- Every notification sent (to whom, when, which template version) is recorded on the breach; the regulator report text is stored with it.
- The postmortem adds the root cause fix and its test, and the threat model of the feature is updated (`security/threat-modelling.md`).
- A tabletop rehearsal once a year: a scenario, the record opened, the scoping query written, the clock checked.

### Advanced — adds

- A named legal contact reachable on weekends and holidays; the regulator notification template is pre-approved.
- Evidence chain of custody: who copied what, when, where it is stored, hashes verified at each hand-over.
- Breach drill twice a year including a tenant-notification dry run.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A bug let tenant B open tenant A's invoices for 3 days | Endpoint disabled; access logs queried for requests where the session tenant differs from the record tenant; the exact invoices and fields go to `BreachAffected` under tenant A; tenant A is told; the fix adds the tenant filter and a `404` test |
| An export file with 20,000 customers' phones on a stolen laptop with full-disk encryption off | Treated as accessed; the file's contents determine the affected list; lawyer decides notification; exports to laptops are stopped (`security/personal-data.md`) |
| A storage bucket of ID card images was public for 2 months | Made private first; bucket access logs (if enabled) decide which objects were fetched by others; without logs, every object in the bucket in that window is counted |
| Logs needed for scoping were rotated | Scope is the widest consistent with what remains; the gap is written in the record; retention is raised as an action item |
| The alert turns out to be a false alarm | The record is closed with the evidence that no data was exposed and the lawyer's sign-off; the clock no longer applies |
| Detected Friday night before a holiday weekend | The clock still runs in hours from `DetectedAt`; the weekend legal contact is called (Advanced) or the owner calls the lawyer directly |
| A tenant asks for the list of affected people of another tenant | Each tenant sees only its own `BreachAffected` rows; another tenant's breach id returns `404` |
| 100×: scoping across 300 million access-log rows for a 3-day window | Query bounded by the time window on the partitioned, time-indexed table, filtered by route and tenant mismatch; inserted into `BreachAffected` with `INSERT … SELECT` in one statement; notifications enqueued in batches of 1,000 |
| Twice / parallel: two engineers start sending customer notices, or the job is re-run | The outbox `DedupeKey` `breach:{BreachId}:{SubjectId}` lets each person receive one notice; only the incident owner starts the send |
| Attacker still has access while notices are prepared | Containment completes and secrets rotate before any notice that could tip them off; the lawyer decides the order if law enforcement is involved |

## Example — Standard, Bun + Drizzle

```ts
export async function OpenBreach(DetectedAt: Date, Summary: string, ReporterId: string) {
  if (Summary.length < 10 || Summary.length > 4_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Summary", Code: "length" }])
  const Day = DetectedAt.toISOString().slice(0, 10)
  const RegulatorHours = await LegalRule<number>("Breach.NotifyRegulatorHours", Day)
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.insert(BreachRecords).values({
      DetectedAt, Summary, ReporterId, Status: "Open",
      RegulatorDueAt: new Date(DetectedAt.getTime() + RegulatorHours * 3_600_000),
    }).returning()
    await WriteAudit(Tx, { TenantId: Config.OwnTenantId, ActorId: ReporterId, Action: "Breach.Opened", EntityType: "Breach", EntityId: Row.Id, Changes: null })
    return Row
  })
}

export const ScopeCrossTenantReads = (BreachId: string, From: Date, To: Date, Route: string) => db.execute(sql`
  INSERT INTO "BreachAffected" ("BreachId", "TenantId", "SubjectType", "SubjectId", "Fields")
  SELECT DISTINCT ${BreachId}::uuid, I."TenantId", 'Customer', I."CustomerId", ARRAY['Name', 'Phone', 'Address']
  FROM "AccessLogs" L JOIN "Invoices" I ON I."Id" = L."EntityId"
  WHERE L."CreatedAt" >= ${From.toISOString()}::timestamptz AND L."CreatedAt" < ${To.toISOString()}::timestamptz AND L."Route" = ${Route} AND L."SessionTenantId" <> I."TenantId"
  ON CONFLICT DO NOTHING`)

export async function NotifySubjects(Tx: TTx, BreachId: string, TenantId: string, Template: string, SubjectIds: string[]) {
  if (SubjectIds.length > 1_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "SubjectIds", Code: "max_1000" }])
  await EnqueueMany(Tx, TenantId, SubjectIds.map((SubjectId) => ({
    Name: "Breach.NotifySubject", Data: { BreachId, SubjectId, Template }, DedupeKey: `breach:${BreachId}:${SubjectId}`,
  })))
}
```

`AccessLogs` is whatever per-request record the project keeps with the session tenant and entity ids (`security/security-events.md`, `backend/data/audit-log.md`); without one, scope from Nginx logs and request ids. `BreachAffected` has a unique key on `(BreachId, TenantId, SubjectType, SubjectId)`. Dates go into the raw `sql` as ISO strings cast to `timestamptz`; the postgres driver rejects a JS `Date` there. The notification job reads contacts at send time and skips subjects already deleted. Breach tables are readable only by the incident owner's role, and they hold ids, not copies of the leaked values.

Other stacks: incident tools (PagerDuty, incident.io) can host the timeline; keep `BreachRecords` and `BreachAffected` in our database, because the notification jobs and the evidence need them.

## Verify

- [ ] `[M]` A test breach record shows the regulator deadline as an absolute time computed from `DetectedAt` and the confirmed rule.
- [ ] `[M]` The runbook names the lawyer, the incident owner backup, and where evidence is stored.
- [ ] `[S]` Re-running the subject notification job sends no second message to anyone.
- [ ] `[S]` A tenant's breach report contains only its own subjects.
- [ ] `[S]` The yearly tabletop is recorded with its date and action items.
- [ ] `[A]` Evidence files carry hashes that match at each hand-over.

## Pitfalls

- **Starting the clock when the investigation "confirms" the breach** → deadlines missed by days → `DetectedAt` at first reasonable grounds.
- **Cleaning the server before copying logs** → no way to scope, so everyone counts as affected → evidence first.
- **Emailing all tenants about every tenant's breach** → a second data leak → per-tenant scoping.
- **Notices from a spreadsheet** → duplicates, misses, no record → `BreachAffected` and deduped jobs.

## Related

`practices/incident-postmortem.md` · `security/privacy-law-egypt.md` · `security/personal-data.md` · `security/secret-rotation-runbook.md` · `security/security-events.md` · `backend/reliability/kill-switches.md` · `security/threat-modelling.md`
