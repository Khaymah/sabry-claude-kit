# Recruitment pipeline

- **Situation:** job openings, applicants and CVs, pipeline stages (screening, interview, offer), moving candidates on a board, the same person applying twice, offer letters needing approval, hiring the candidate as an employee, "المتقدم متكرر", "العرض محتاج موافقة المدير".
- **Skip when:** an applicant tracking system (Workable, LinkedIn Talent and similar) is the source of truth; then store only what we receive by webhook and the hire event.
- **Decision:** a candidate is one person per tenant, deduplicated by normalised email (an E.164 phone match is a duplicate suggestion, unless the owner makes phone unique); an application is a unique candidate × job row that moves through the job's configured stages with every move stored as an event; an offer is a versioned record that must be approved under amount-based rules before it can be sent, and acceptance creates the employee exactly once. Stage names, approval bands and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few openings a month: public apply form, stages, notes, manual hire |
| Standard | Several recruiters, duplicate handling, offer approvals, retention of rejected candidates' data |
| Advanced | Mass hiring, scorecards, job-board integrations, offer e-signature, headcount control |

## Rules

### Minimum — always, never cut

- `Candidates (TenantId, FullName, EmailNormalized, Phone)` with a partial unique index `(TenantId, EmailNormalized)` where not null and not deleted; email is lowercased and trimmed, phone is E.164 (`domains/egypt/phone-numbers.md`). Phones repeat inside families, so a phone match is a duplicate suggestion; a unique `(TenantId, Phone)` exists only if the owner chooses it.
- `Applications (TenantId, CandidateId, JobId, StageId, Status, Version)` unique `(TenantId, CandidateId, JobId)`: applying twice to one job returns the existing application.
- A stage move is a conditional update on `Version` plus an append-only `ApplicationEvents` row (from, to, actor, reason, time). Terminal statuses (`Rejected`, `Withdrawn`, `Hired`) need an explicit reopen event.
- The public apply form is rate limited (`backend/reliability/rate-limit.md`) and bounded at the edge (name ≤ 120 chars, email ≤ 254, cover note ≤ 5,000, one CV of PDF/DOCX ≤ 5 MB checked by magic bytes); CV files go through `backend/files/uploads.md` into private storage, and are served by short signed URLs.
- Candidate data is personal data (`security/personal-data.md`): recruiters see candidates of their tenant and their jobs only; the job scope is in every query's and every stage move's `WHERE`, and a foreign application, candidate or stage id → 404. The target stage must belong to the application's own job.

### Standard — adds

- Soft duplicates (same normalised name, different contacts) are suggestions shown to the recruiter, never merged automatically. A merge moves applications and events to the surviving row in one transaction, locking both candidates ordered by `Id`.
- Offers: `Offers (TenantId, ApplicationId, CandidateId, Version, SalaryMinor, Currency, StartDate, ExpiresAt, Status)`; approvers are chosen by policy bands on salary and grade; the requester cannot approve; any edit to an approved offer creates version n+1 and resets approvals.
- An offer is sent only when `Approved` and not expired; acceptance is a single-use random token (≥ 128 bits from `crypto.randomBytes`), stored only as its SHA-256 hash and looked up by that hash, checked against `ExpiresAt` in Africa/Cairo; the token never appears in logs.
- Acceptance, the application's move to `Hired` and the employee row are one transaction; unique `Employees (TenantId, CandidateId)` makes a replay return the same employee.
- Rejected candidates' data is kept for the retention period the owner states, then anonymised by a job (`backend/data/data-retention.md`); consent to keep a CV for future roles is recorded with a date.

### Advanced — adds

- Headcount: `Jobs.Openings` and `Jobs.Filled`; acceptance increments `Filled` with `WHERE "Filled" < "Openings"`; a full job needs an approver's override to accept another.
- Scorecards per stage with required fields; a move past a stage requires its scorecards submitted.
- Job-board applications arrive by webhook with the board's id stored unique, so redelivery adds nothing (`backend/reliability/idempotency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Applies twice to one job with `Ahmed@Mail.com` then `ahmed@mail.com ` | Same candidate, same application; the second CV is attached as a new version |
| Applies with `01012345678`, later with `+201012345678` | Same candidate after E.164 normalisation |
| Same person applies to two jobs | One candidate, two applications |
| Two candidates share a phone (family member) | Both saved; the phone match is shown as a duplicate suggestion; blocked only if the owner chose phone uniqueness |
| Offer approved, recruiter raises the salary | Version 2, status `PendingApproval`; version 1 cannot be sent |
| Candidate opens the acceptance link after `ExpiresAt` | `410` (or the project's code); the offer stays unaccepted |
| Candidate asks for their data to be deleted | Personal fields anonymised, CV files deleted; counts and stage history kept without identity |
| Two recruiters merge the same pair in opposite directions at once | Both lock in `Id` order; the second sees one candidate already merged and gets `409` |
| Recruiter moves an application to a `StageId` of another job or tenant | `409 APPLICATION_EDIT_CONFLICT`, no event: the stage must exist for the application's job in the tenant |
| Recruiter opens an application id of a job they are not assigned to | `404` |
| Data at 100×: 100,000 applicants for a mass hiring, 50 applies/s at peak | Board columns keyset-paginated 50 per stage on `(TenantId, JobId, StageId, UpdatedAt DESC, Id)`, counts per stage from one `GROUP BY`; search on a normalised column (`backend/data/search.md`); CV parsing in a job |
| Twice / parallel: candidate double-clicks "accept" | One employee row (unique `(TenantId, CandidateId)`), the second request returns it |
| Twice / parallel: two offers accepted for a job with one opening (Advanced) | Conditional increment: one fills it, the other `409` pending an override |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MoveStage(Ctx: TCtx, ApplicationId: string, Version: number, FromStageId: string, ToStageId: string, Reason?: string) {
  if (Reason && Reason.length > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "too_big", Params: { Max: 500 } }])
  return db.transaction(async (Tx) => {
    const [App] = await Tx.update(Applications).set({ StageId: ToStageId, Version: sql`${Applications.Version} + 1` })
      .where(and(eq(Applications.Id, ApplicationId), eq(Applications.TenantId, Ctx.TenantId), inArray(Applications.JobId, Ctx.JobIds),
        eq(Applications.Version, Version), eq(Applications.StageId, FromStageId), eq(Applications.Status, "Active"),
        sql`EXISTS (SELECT 1 FROM "JobStages" S WHERE S."Id" = ${ToStageId} AND S."TenantId" = ${Ctx.TenantId} AND S."JobId" = ${Applications.JobId})`))
      .returning()
    if (!App) throw new AppError("APPLICATION_EDIT_CONFLICT", 409)
    await Tx.insert(ApplicationEvents).values({ TenantId: Ctx.TenantId, ApplicationId, FromStageId, ToStageId, ActorId: Ctx.UserId, Reason })
    return App
  })
}

export async function AcceptOffer(TenantId: string, OfferId: string) {
  return db.transaction(async (Tx) => {
    const [Offer] = await Tx.update(Offers).set({ Status: "Accepted" })
      .where(and(eq(Offers.Id, OfferId), eq(Offers.TenantId, TenantId), eq(Offers.Status, "Sent"), gt(Offers.ExpiresAt, sql`now()`)))
      .returning()
    if (!Offer) return ExistingEmployeeOrThrow(Tx, TenantId, OfferId)
    const [Created] = await Tx.insert(Employees).values(EmployeeFromOffer(Offer)).onConflictDoNothing({ target: [Employees.TenantId, Employees.CandidateId] }).returning()
    const Employee = Created ?? (await Tx.select().from(Employees).where(and(eq(Employees.TenantId, TenantId), eq(Employees.CandidateId, Offer.CandidateId))))[0]
    await Tx.update(Applications).set({ Status: "Hired" }).where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, Offer.ApplicationId)))
    return Employee
  })
}
```

`AcceptOffer` is called after the token hash resolved `TenantId` and `OfferId`; the client never sends either. `ExistingEmployeeOrThrow` returns the employee for an already-accepted offer and throws the expired or not-sent error otherwise.

## Verify

- [ ] `[M]` Applying twice to one job with different email casing yields one application.
- [ ] `[M]` Moving a stage with an old `Version` returns 409 and writes no event.
- [ ] `[S]` Editing an approved offer resets approvals; sending version 1 fails.
- [ ] `[S]` Parallel accepts create one employee.
- [ ] `[A]` A job's `Filled` never exceeds `Openings` without an override record.

## Pitfalls

- **Raw email and phone as duplicate keys** → the same person three times → normalise first.
- **Auto-merging by name** → two different "Mohamed Ahmed" become one → suggestions only.
- **Offer edited in place after approval** → unapproved salary sent → versions with reset approvals.
- **CVs in a public bucket** → personal data leak → private storage with signed URLs.

## Related

`domains/egypt/phone-numbers.md` · `backend/files/uploads.md` · `security/personal-data.md` · `backend/data/data-retention.md` · `backend/data/concurrency.md` · `backend/auth/rbac.md`
