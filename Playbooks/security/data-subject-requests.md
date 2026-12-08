# Data subject requests

- **Situation:** "a customer emailed asking for all the data we have about them", "correct my name", "stop using my data for marketing", a deletion request from someone who is not a user (a lead, a patient of a clinic tenant), a request arriving by WhatsApp or phone, a deadline the client's lawyer gave us, a tenant asking us to help answer their customer.
- **Skip when:** the product holds no personal data. What to export and how to anonymise: `security/personal-data.md` and `backend/data/data-retention.md`; the in-app "Delete account" button: `backend/auth/account-deletion.md`; legal values: `security/privacy-law-egypt.md`. This file is the request workflow that ties them together.
- **Decision:** every request, whatever channel it came from, becomes one `DataRequests` row with its type, the verified subject, the controller (us or a tenant), a due date computed from the confirmed legal deadline in working days and stored on the row, and an outcome; identity is verified through a contact we already hold, never one the requester supplies; the work runs as jobs driven by the processing register; and every step is logged as evidence. Types, statuses and codes are defaults when the project has none; verification through existing contacts and the stored due date stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any product with personal data: one tracked request list, verification, export and deletion through the register, due dates |
| Standard | Real customers or a B2B product: all request types, controller routing to tenants, processor notifications, reminders before the due date |
| Advanced | Regulated data or many requests: self-service portal for non-users, per-tenant request tooling, evidence export, monthly metrics |

## Rules

### Minimum — always, never cut

- One `DataRequests` row per request, whatever the channel (in-app, email, support ticket, WhatsApp, letter): `Type` (`Access`, `Correction`, `Deletion`, `Restriction`, `Objection`, `ConsentWithdrawal`), `SubjectType` and `SubjectId`, `ControllerTenantId` (null when we are the controller), `ReceivedAt`, `DueOn`, `Status`, `Outcome`.
- Identity: a signed-in user re-authenticates (`backend/auth/step-up-auth.md`); anyone else gets a one-time code to the phone or email we already have for them. Data is never sent to a new address given in the request.
- `DueOn` = received date plus the deadline from `LegalRules` (`Dsr.DeadlineWorkingDays`) using the tenant's working-day calendar (`backend/data/working-days-holidays-calendar.md`), stored on the row when created; later rule changes do not move it.
- The self-service request is always about the verified requester: no endpoint takes a `SubjectId` from the requester's input.
- Access exports are built from the processing register, contain only the subject's own data (other people in shared threads are redacted), run as a job, and are delivered by a link that expires in 7 days and needs the same verification (`backend/files/signed-urls-storage.md`).
- Deletion follows the retention classes: personal data deleted or anonymised, records the law requires kept without the link to the person, and the reply says what was kept and why (`backend/data/data-retention.md`).
- Every step (received, verified, started, sent, closed) writes an audit row (`backend/data/audit-log.md`); the request rows are kept as evidence for the period the lawyer sets.

### Standard — adds

- B2B routing: a request about a tenant's customer, employee or patient goes to that tenant (the controller) within 2 working days with the request details; the tenant's admin acts through tenant tooling, and we act only on the tenant's instruction.
- Correction changes current records and is audited; issued legal documents (invoices, signed contracts) are not rewritten; a correction note is added where the lawyer requires.
- Restriction and objection set flags that the features read (`ProcessingRestricted`, per-purpose consent rows in `security/privacy-law-egypt.md`); marketing and profiling jobs filter on them.
- Processors in the register (email, SMS, analytics, CRM) receive deletion and restriction through their APIs as outbox jobs; failures retry and block closing the request.
- Reminders to the request owner at half the time and two working days before `DueOn`; an overdue request alerts the owner.
- Refusal or extension is a recorded outcome with the reason the lawyer accepts (legal hold, request not verifiable, repeated request), and the requester is told.

### Advanced — adds

- A public request page for people without accounts (leads, patients) with CAPTCHA and verification to the contact on file.
- Tenant admins see and answer their own subjects' requests with the same workflow and due dates, scoped to their tenant.
- Monthly metrics: requests by type, median time to close, overdue count.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone emails from `new@mail.com` saying "I'm the customer with phone 0101…, send me my data" | Verification code goes to the phone on file; the export link goes to the contact on file, never to `new@mail.com` |
| A request about a clinic tenant's patient reaches our support | Routed to the clinic (controller) within 2 working days; we do not export or delete on our own |
| Deletion requested by a customer with invoices from last year | Personal fields anonymised; invoices kept for the legal period with the person's link removed; the reply lists what was kept |
| Correction of a name printed on an issued e-invoice | Profile corrected and audited; the issued invoice unchanged; a credit or correction document only if the accountant says so |
| The same person files a second deletion while the first runs | Unique active request per subject and type: the second returns the first's id and status |
| Due date falls in the Eid holidays | `DueOn` comes from the tenant calendar, which skips confirmed holidays; provisional holidays are flagged so the owner does not rely on them |
| Tenant B's admin opens request `{id}` belonging to tenant A | Query carries B's `TenantId` → `404` |
| Attacker uses the public request page to harvest another person's data by typing their phone | The code and the export go only to that phone's owner; the attacker gets the same neutral reply for every number; per-IP limits apply |
| Request body with a 50,000-character free-text field or an unknown type | `400 VALIDATION_FAILED`: type from the enum, free text capped at 2,000 characters |
| 100×: 500 requests in a day after a news story | Jobs queue with per-tenant fairness, ordered by `DueOn`; exports stream in keyset batches, so one large subject does not delay the rest; the list screen is paginated by `DueOn` with an index `(TenantId, Status, DueOn)` |
| Twice / parallel: the deletion job and an access export run for the same subject | The export reads a snapshot taken before deletion starts, or the deletion waits for the export (`security/personal-data.md`); never a half-deleted export |

## Example — Standard, Bun + Drizzle

```ts
export async function OpenRequest(TenantId: string | null, Subject: { Type: "User" | "Customer" | "Lead"; Id: string }, Type: TRequestType, Channel: string) {
  const Received = LocalToday("Africa/Cairo")
  const Days = await LegalRule<number>("Dsr.DeadlineWorkingDays", Received)
  const Cal = await LoadDayCalendar(TenantId ?? Config.OwnTenantId, await DefaultCalendarId(TenantId), Received, AddDays(Received, 2 * Days + 30))
  const { DueOn, Provisional } = AddWorkingDays(Cal, Received, Days)
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.insert(DataRequests).values({
      TenantId: TenantId ?? Config.OwnTenantId, ControllerTenantId: TenantId, SubjectType: Subject.Type, SubjectId: Subject.Id,
      Type, Channel, Status: "AwaitingVerification", DueOn, DueProvisional: Provisional,
    }).onConflictDoNothing({ target: [DataRequests.TenantId, DataRequests.SubjectId, DataRequests.Type], where: sql`${DataRequests.Status} NOT IN ('Closed', 'Refused')` })
      .returning()
    if (!Row) {
      const [Existing] = await Tx.select().from(DataRequests).where(and(eq(DataRequests.TenantId, TenantId ?? Config.OwnTenantId),
        eq(DataRequests.SubjectId, Subject.Id), eq(DataRequests.Type, Type), notInArray(DataRequests.Status, ["Closed", "Refused"])))
      return Existing
    }
    await WriteAudit(Tx, { TenantId: Row.TenantId, ActorId: null, Action: "DataRequest.Opened", EntityType: "DataRequest", EntityId: Row.Id, Changes: { Type, Channel } })
    await Enqueue(Tx, Row.TenantId, "DataRequest.SendVerification", { RequestId: Row.Id })
    return Row
  })
}
```

The partial unique index `(TenantId, SubjectId, Type) WHERE "Status" NOT IN ('Closed', 'Refused')` matches the `onConflictDoNothing` target, so a parallel duplicate returns the existing request. `SendVerification` looks up the subject's stored contact and sends the code through `GuardSms` or email after commit. `Subject.Id` for self-service comes from the session, and for staff-entered requests from a lookup in the same tenant. Requests where a tenant is the controller are created in that tenant and shown in its admin.

Other stacks: privacy-request SaaS tools (DSR portals) can front the intake; keep the request rows, due dates and audit in our database so the evidence stays with the data.

## Verify

- [ ] `[M]` A request from an unknown email address cannot receive any data; the code goes to the contact on file.
- [ ] `[M]` Each open request shows a stored `DueOn`; changing `Dsr.DeadlineWorkingDays` does not move it.
- [ ] `[M]` An access export of a user in a shared thread contains no other person's name or phone.
- [ ] `[S]` A request about a tenant's customer appears in that tenant's admin, not processed by us alone.
- [ ] `[S]` A deletion request stays open while a processor deletion call keeps failing.
- [ ] `[A]` The monthly metrics show overdue requests as zero or each with a recorded reason.

## Pitfalls

- **Answering by email to whoever asked** → personal data handed to an impostor → verify through the contact on file.
- **Computing the deadline on the fly** → it shifts when holidays or rules change → store `DueOn` at creation.
- **Acting on a tenant's customer directly** → we override the controller's legal decisions → route to the tenant.
- **Deleting in our database only** → copies stay at the email and SMS providers → processor jobs that block closing.

## Related

`security/personal-data.md` · `backend/data/data-retention.md` · `backend/auth/account-deletion.md` · `security/privacy-law-egypt.md` · `backend/data/working-days-holidays-calendar.md` · `backend/auth/step-up-auth.md` · `backend/data/audit-log.md`
