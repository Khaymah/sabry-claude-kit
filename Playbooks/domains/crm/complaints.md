# Customer complaints

- **Situation:** formal complaints ("شكوى") about a product, a delivery, a rep's behaviour or a bill; acknowledging within a day and resolving within a deadline; complaints about a specific employee; compensation (refund, credit, gift) approved by a manager; "the customer went to Consumer Protection (جهاز حماية المستهلك) or the regulator"; complaint reports by root cause for management.
- **Skip when:** ordinary support questions and problems (`domains/support/helpdesk-tickets.md`); a complaint process run entirely in a regulator's own portal with nothing tracked in our product.
- **Decision:** a complaint is its own record (or a ticket with `Kind = 'Complaint'` and the extra columns below) with a per-tenant number, the date the customer actually complained, a category and severity, an owner from the complaints team who is never the person complained about, acknowledgement and resolution due times stored from dated policy rows, and a close that requires a root cause, a resolution and the customer's answer (or a recorded no-reply); compensation is a separate row approved once and paid through the refund flow with its id as the idempotency key; complaints are never deleted or merged away. Names, states and deadlines are defaults when the project has none; legal deadlines are dated rows confirmed by the owner's lawyer. Tenant filter, restricted visibility, conflict-of-interest check and idempotent compensation are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Complaints logged with category, owner, resolution and dates |
| Standard | Deadlines in business time, conflict-of-interest rule, restricted visibility, compensation with approval, root-cause reports |
| Advanced | Regulated sectors with reporting to an authority, external escalation tracking, trend alerts, quality reviews of closed complaints |

## Rules

### Minimum — always, never cut

- `Complaints(TenantId, Id, Number, ContactId, Channel, ReceivedAt, Category, Severity, SubjectUserId, OwnerId, Status, RootCauseCode, Resolution, CustomerResponse, AcknowledgeDueAt, ResolveDueAt, ClientRequestId, Version)`; `Number` from `NextNumber(Tx, TenantId, "Complaint", Year)` (`backend/data/ids-and-numbers.md`).
- `ReceivedAt` is when the customer complained (a call at 10:00 logged at 15:00 is 10:00), not later than now and not older than 30 days → else `400 VALIDATION_FAILED`. Descriptions at most 10,000 characters, stored as plain text.
- Complaints are visible to the complaints team, managers with `Complaints.Read` and the owner; the person in `SubjectUserId` and ordinary reps see only an "open complaint" badge on the contact. Not allowed or another tenant → `404`.
- The owner can never be the `SubjectUserId` (nor report to them, when the org chart is known) → `422 COMPLAINT_OWNER_CONFLICT`.
- Complaints are never hard-deleted; a mistaken entry is `Withdrawn` with a reason.

### Standard — adds

- States: `Received → Acknowledged → Investigating → Proposed → Resolved → Closed`, plus `Withdrawn` and `ExternallyEscalated`; transitions only through `Transition()` with `WHERE "Status" = $from AND "Version" = $v` (`backend/workflows/state-machines.md`); stale → `409 EDIT_CONFLICT`.
- Due times come from `ComplaintPolicies(TenantId, Category, Severity, AcknowledgeMinutes, ResolveMinutes, CalendarId, EffectiveFrom)` and are stored at creation through `backend/workflows/sla-timers.md` (default: acknowledge in 1 business day, resolve in 10 business days); sector deadlines (consumer protection, the Central Bank for banks, NTRA for telecom, FRA for insurance) are dated `LegalRules` rows the owner's lawyer confirms, never constants (`security/privacy-law-egypt.md`).
- Acknowledgement is a public message to the customer with the complaint number and the expected date; an auto-acknowledgement counts only when the policy says so.
- `Closed` requires `RootCauseCode` from a tenant list, a `Resolution` text, and `CustomerResponse` of `Accepted`, `Rejected` or `NoReply` (after N days, default 5 business days, recorded by a job) → else `409 PRECONDITION_FAILED` naming the missing fields (`backend/workflows/state-machines.md`); closing from any status but `Resolved` → `409 INVALID_TRANSITION`.
- A customer who rejects the resolution within 30 days reopens it (`Investigating`, `ReopenCount + 1`); after that, a new complaint linked by `RelatedComplaintId`.
- Compensation: `ComplaintCompensations(TenantId, ComplaintId, Kind, AmountMinor, Currency, Status, RequestedBy, ApprovedBy)`; amounts above the requester's limit need approval by someone else (`backend/workflows/approvals.md`) through `WHERE "Status" = 'Pending'`; approval enqueues the refund or credit with the compensation id as idempotency key (`domains/billing/refunds.md`); a second approval → `409 ALREADY_DECIDED`.
- The same customer complaining by phone and email about the same issue: link the second to the first (`RelatedComplaintId`, `IsDuplicate`); duplicates are excluded from counts but never merged away.
- Reports: by category, root cause, subject employee (managers only), on-time rate from stored due times, per month of `ReceivedAt` in the tenant zone.

### Advanced — adds

- External escalation records the authority, its reference and its deadlines; the authority's requests become tasks with those deadlines.
- Trend alerts: complaints in one category above a weekly threshold alert the owner.
- Quality review: a sample of closed complaints is reviewed by a second person with a checklist.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Complaint about rep Ahmed, a manager assigns it to Ahmed | `422 COMPLAINT_OWNER_CONFLICT`; nothing changes. A user outside the complaints team → `422 OWNER_NOT_ELIGIBLE` |
| Ahmed opens the complaint id from a link | `404`; he sees only the badge on the contact |
| Customer complained by phone Thursday 16:30, logged Sunday 10:00 (calendar Sun–Thu 09:00–17:00, acknowledge in 1 business day = 480 business minutes) | `ReceivedAt` Thursday 16:30; acknowledgement due Sunday 16:30, so the late log leaves 6.5 hours, not a fresh day; logged Monday it shows overdue |
| Close pressed with no root cause | `409 PRECONDITION_FAILED` with `Missing: ["RootCauseCode"]` |
| Two managers approve the same 2,000 EGP compensation | One conditional update wins; one refund job; the other gets `409 ALREADY_DECIDED` |
| Compensation amount `"2000.555"` EGP or negative | `400 VALIDATION_FAILED` (`backend/data/money.md`) |
| Customer rejects the resolution 10 days after `Resolved` | Back to `Investigating`, `ReopenCount = 1`, the resolve clock continues per policy |
| No `LegalRules` row for the tenant's sector | The tenant default policy applies and the complaints screen shows "legal deadline not configured" to admins |
| A customer portal user requests another customer's complaint number | `404`; the query filters by requester and tenant |
| Old complaints imported without root cause | Kept `Closed` with `RootCauseCode = 'unknown-legacy'`; excluded from root-cause charts and counted separately |
| Data at 100×: 500k complaints, monthly management report | Index `(TenantId, ReceivedAt)` and `(TenantId, Status, ResolveDueAt)`; the report is one grouped query per month, cached; lists never load descriptions |
| Twice / parallel: the complaint form is submitted twice | Unique `(TenantId, ClientRequestId)` → the second returns the first complaint with its number |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AssignComplaint(Ctx: TCtx, ComplaintId: string, OwnerId: string, Version: number) {
  const [Row] = await db.update(Complaints).set({ OwnerId, Version: sql`${Complaints.Version} + 1` })
    .where(and(
      eq(Complaints.TenantId, Ctx.TenantId), eq(Complaints.Id, ComplaintId), eq(Complaints.Version, Version),
      or(isNull(Complaints.SubjectUserId), ne(Complaints.SubjectUserId, OwnerId)),
      sql`EXISTS (SELECT 1 FROM "TeamMembers" M WHERE M."TenantId" = ${Ctx.TenantId} AND M."UserId" = ${OwnerId} AND M."TeamId" = ${Ctx.ComplaintsTeamId})`,
    ))
    .returning()
  if (Row) return Row
  const [Current] = await db.select({ SubjectUserId: Complaints.SubjectUserId, Version: Complaints.Version }).from(Complaints)
    .where(and(eq(Complaints.TenantId, Ctx.TenantId), eq(Complaints.Id, ComplaintId)))
  if (!Current) throw new AppError("NOT_FOUND", 404)
  if (Current.SubjectUserId === OwnerId) throw new AppError("COMPLAINT_OWNER_CONFLICT", 422)
  if (Current.Version === Version) throw new AppError("OWNER_NOT_ELIGIBLE", 422)
  throw new AppError("EDIT_CONFLICT", 409, { Version: Current.Version })
}

export async function CloseComplaint(Ctx: TCtx, ComplaintId: string, Version: number) {
  const [Row] = await db.update(Complaints).set({ Status: "Closed", ClosedAt: sql`now()`, Version: sql`${Complaints.Version} + 1` })
    .where(and(
      eq(Complaints.TenantId, Ctx.TenantId), eq(Complaints.Id, ComplaintId), eq(Complaints.Version, Version), eq(Complaints.Status, "Resolved"),
      isNotNull(Complaints.RootCauseCode), isNotNull(Complaints.Resolution), isNotNull(Complaints.CustomerResponse),
    ))
    .returning()
  if (Row) return Row
  const [C] = await db.select().from(Complaints).where(and(eq(Complaints.TenantId, Ctx.TenantId), eq(Complaints.Id, ComplaintId)))
  if (!C) throw new AppError("NOT_FOUND", 404)
  if (C.Version !== Version) throw new AppError("EDIT_CONFLICT", 409, { Status: C.Status, Version: C.Version })
  if (C.Status !== "Resolved") throw new AppError("INVALID_TRANSITION", 409, { Current: C.Status, Requested: "Closed" })
  const Missing = (["RootCauseCode", "Resolution", "CustomerResponse"] as const).filter((F) => C[F] === null)
  throw new AppError("PRECONDITION_FAILED", 409, { Missing })
}
```

Both checks live in the `WHERE`, so a parallel edit cannot slip between check and write. The route has already loaded the complaint through the visibility rule (complaints team, managers or owner), so the error reads cannot reveal a complaint to someone outside it. The reporting-line check against the org chart is an extra `NOT EXISTS` where the project has one.

## Verify

- [ ] `[M]` Assigning a complaint to its subject returns `422 COMPLAINT_OWNER_CONFLICT`; the subject reading it gets `404`.
- [ ] `[S]` Closing without a root cause returns `409 PRECONDITION_FAILED` naming the field.
- [ ] `[S]` Parallel approvals of one compensation produce one refund.
- [ ] `[S]` A complaint received Thursday 16:30 shows the same due time on the screen and in the monthly report.
- [ ] `[A]` An authority's request creates a task with the authority's deadline.

## Pitfalls

- **Complaints as ordinary tickets visible to everyone** → the employee complained about reads the investigation → restricted visibility.
- **`ReceivedAt` = row creation time** → late logging hides breaches → the customer's actual time.
- **Compensation paid from the complaint screen directly** → double refunds on retry → approved row, refund job with its id as key.

## Related

`domains/support/helpdesk-tickets.md` · `backend/workflows/sla-timers.md` · `backend/workflows/approvals.md` · `domains/billing/refunds.md` · `domains/support/escalations.md` · `security/privacy-law-egypt.md`
