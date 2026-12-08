# E-service applications and fees

- **Situation:** a government body, syndicate, chamber, university or utility offers online services (طلب خدمة / استخراج شهادة / تصريح): the citizen fills an application, pays the fee by Fawry or card, an officer reviews, asks for missing papers, approves or rejects, a certificate is issued; "the application was processed before the fee was paid", "rejected with no reason", "the fee changed after I submitted", "I paid twice".
- **Skip when:** a simple contact or complaint form (`domains/government/citizen-complaints.md`); renewals of an existing licence (`domains/government/licences-permits-renewals.md` builds on this file). Field-level review comments and resubmission: `backend/workflows/multi-step-submissions-review.md`.
- **Decision:** an application is a state machine `Draft → Submitted → AwaitingPayment → Paid → InReview ⇄ InfoRequested → Approved | Rejected → Issued` (plus `Cancelled`, `Abandoned`) driven only by guarded transitions; fees are copied from dated `ServiceFees` rows at submission and frozen on the application, review work is reachable only from `Paid`, and every decision is an append-only `ApplicationDecisions` row with a reason code from a catalogue, free text and the legal reference, by an officer who is not the applicant. Fee values, processing times and appeal periods are dated rows the owner's legal team confirms; codes and names are defaults when the project has none; fees before processing, recorded reasons and the tenant and applicant filters are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two services, manual review, one payment method |
| Standard | A service catalogue, online payment, statutory processing times, info requests, appeals |
| Advanced | Many agencies and branches, inter-agency checks, certificate verification at scale, published performance figures |

## Rules

### Minimum — always, never cut

- `Applications(Id, TenantId, BranchId, Number, ServiceTypeId, ApplicantId, Status, FeeTotalMinor, Currency, SubmittedAt, PaidAt, PaymentId, DueOn, AssignedTo, Version)`; numbers from `NextNumber(Tx, TenantId, "App:<ServiceCode>", Year)` taken last in the submit transaction.
- Transitions follow `backend/workflows/state-machines.md`: action endpoints, guarded `UPDATE … WHERE "Status" IN (…)`, `StatusHistory` row in the same statement; illegal → `409 INVALID_TRANSITION`.
- Fees: at submit, `ApplicationFees(ApplicationId, FeeCode, AmountMinor, ServiceFeeRowId)` are copied from the `ServiceFees` rows effective on the Cairo submit date; later fee changes never touch them. No confirmed fee row for the service and date → `409 FEE_NOT_CONFIGURED`, the application stays `Draft`.
- `AwaitingPayment → Paid` happens only from a verified payment (webhook or inquiry, `security/incoming-webhook-verification.md`) whose amount and currency equal `FeeTotalMinor`; an officer cannot mark an application paid by hand without the finance permission and a receipt reference.
- Claiming for review, requesting info and deciding are possible only from `Paid`/`InReview`; an officer's work queue lists `Paid` applications only.
- A decision needs `ReasonCode` from `DecisionReasons(ServiceTypeId, Code, TextAr, LegalReference, Outcome)` and, for rejection, free text of 10–2,000 characters → else `400 VALIDATION_FAILED`; decisions are never edited, a reversal is a new decision (after appeal) referencing the old one.
- The applicant reads only their own applications (`WHERE "ApplicantId" = $me`); officers only their agency and branch; any other id → `404`. An officer cannot claim or decide an application whose applicant is their own citizen record → `403 OWN_APPLICATION`.

### Standard — adds

- Statutory processing time: `DueOn` = `Paid` date + the service's working days on the agency calendar (`backend/data/working-days-holidays-calendar.md`), stored at `Paid`; overdue applications escalate (`backend/workflows/reminders-escalations.md`).
- `InfoRequested` pauses the clock (`backend/workflows/sla-timers.md`) and sets an applicant deadline from the service row; no answer by then → `Abandoned` by the job, with the service's refund rule applied.
- Payment references (Fawry, card) expire per provider; a new reference reuses the frozen fee. A second successful payment for the same application is refunded automatically and flagged (`domains/payments-egypt/gateway-refunds-voids.md`).
- Refund on rejection, cancellation or abandonment follows the service's dated `RefundRule` (none, full, fee minus processing part); the applicant sees the rule before paying.
- Appeal (تظلم): allowed within the service's appeal period after a rejection; it creates an `Appeal` reviewed by a different officer or committee, whose decision is a new `ApplicationDecisions` row.
- Required documents per service are validated at submit (type, size, count) and stored privately (`backend/files/uploads.md`); national ID handling per `domains/egypt/national-id.md`.
- Issued documents carry a number and a random verification token (QR); the public verification page shows validity, document type and issue date only (`backend/data/ids-and-numbers.md`).

### Advanced — adds

- Inter-agency checks (another authority's clearance) as Outbox jobs after commit, their answers stored as data on the application.
- Published statistics per service: median processing days, approval rate, overdue count, from stored timestamps.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Officer opens an application still `AwaitingPayment` and clicks Approve | `409 INVALID_TRANSITION`; it is not in any work queue |
| Fee row changes from 250.00 to 300.00 the day after submission, applicant pays on day 3 | Pays 250.00, the frozen amount |
| Payment webhook amount 200.00 for a 250.00 application | Not marked paid; payment held for reconciliation; applicant told to contact support |
| Applicant pays by card and by Fawry within minutes | First verified payment moves it to `Paid`; the second is refunded and flagged |
| Rejection with an empty reason or a code not in the catalogue | `400 VALIDATION_FAILED`; nothing decided |
| Officer decides an application where he is the applicant | `403 OWN_APPLICATION` |
| Applicant reads `/applications/:Id` of another citizen or tenant | `404` |
| No answer to an info request by its deadline | Job moves it to `Abandoned` with `ActorType = System`, applies the refund rule, notifies the applicant once |
| Appeal filed one day after the appeal period ends | `409 APPEAL_PERIOD_ENDED` with the end date |
| Data at 100×: 2M applications a year, 500 officers | Work queue on partial index `(TenantId, ServiceTypeId, BranchId, PaidAt) WHERE "Status" = 'Paid'`; claims with `FOR UPDATE SKIP LOCKED`; history keyset-paged |
| Twice / parallel: two officers claim the same application | Guarded `Paid → InReview` with `AssignedTo`: one succeeds, the other `409 INVALID_TRANSITION` |
| Twice: the same payment webhook delivered twice | `ProcessedWebhooks` unique key: one transition, one receipt |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmPayment(Tx: TTx, TenantId: string, ApplicationId: string, Paid: { AmountMinor: bigint; Currency: string; PaymentId: string }) {
  const Rows = await Tx.update(Applications)
    .set({ Status: "Paid", PaidAt: sql`now()`, PaymentId: Paid.PaymentId, Version: sql`${Applications.Version} + 1` })
    .where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, ApplicationId), eq(Applications.Status, "AwaitingPayment"),
      eq(Applications.FeeTotalMinor, Paid.AmountMinor), eq(Applications.Currency, Paid.Currency)))
    .returning({ Id: Applications.Id, ServiceTypeId: Applications.ServiceTypeId })
  if (Rows.length) {
    await Tx.insert(StatusHistory).values({ TenantId, EntityType: "Application", EntityId: ApplicationId, FromStatus: "AwaitingPayment", ToStatus: "Paid", ActorType: "System", Reason: Paid.PaymentId })
    return { Applied: true }
  }
  const [Current] = await Tx.select({ Status: Applications.Status, PaymentId: Applications.PaymentId }).from(Applications)
    .where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, ApplicationId)))
  if (!Current) throw new AppError("APPLICATION_NOT_FOUND", 404)
  if (Current.PaymentId === Paid.PaymentId) return { Applied: false }
  await Enqueue(Tx, TenantId, Current.Status === "AwaitingPayment" ? "Payment.HoldMismatch" : "Payment.RefundDuplicate", { ApplicationId, PaymentId: Paid.PaymentId })
  return { Applied: false }
}

export async function Decide(Ctx: TCtx, ApplicationId: string, In: { Outcome: "Approved" | "Rejected"; ReasonCode: string; Text: string; Version: number }) {
  if (In.Text.length > 2_000 || (In.Outcome === "Rejected" && In.Text.trim().length < 10)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Text", Code: "length" }])
  return db.transaction(async (Tx) => {
    const [App] = await Tx.select({ ApplicantId: Applications.ApplicantId, ServiceTypeId: Applications.ServiceTypeId }).from(Applications)
      .where(and(eq(Applications.TenantId, Ctx.TenantId), eq(Applications.Id, ApplicationId), inArray(Applications.BranchId, Ctx.BranchIds))).for("update")
    if (!App) throw new AppError("APPLICATION_NOT_FOUND", 404)
    if (App.ApplicantId === await CitizenIdOf(Tx, Ctx)) throw new AppError("OWN_APPLICATION", 403)
    const [Reason] = await Tx.select({ LegalReference: DecisionReasons.LegalReference }).from(DecisionReasons)
      .where(and(eq(DecisionReasons.TenantId, Ctx.TenantId), eq(DecisionReasons.ServiceTypeId, App.ServiceTypeId), eq(DecisionReasons.Code, In.ReasonCode), eq(DecisionReasons.Outcome, In.Outcome)))
    if (!Reason) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ReasonCode", Code: "unknown" }])
    const Moved = await Tx.update(Applications).set({ Status: In.Outcome, Version: sql`${Applications.Version} + 1` })
      .where(and(eq(Applications.TenantId, Ctx.TenantId), eq(Applications.Id, ApplicationId), eq(Applications.Status, "InReview"), eq(Applications.AssignedTo, Ctx.UserId), eq(Applications.Version, In.Version)))
      .returning({ Id: Applications.Id })
    if (Moved.length === 0) throw new AppError("INVALID_TRANSITION", 409)
    await Tx.insert(ApplicationDecisions).values({ TenantId: Ctx.TenantId, ApplicationId, Outcome: In.Outcome, ReasonCode: In.ReasonCode, Text: In.Text, LegalReference: Reason.LegalReference, DecidedBy: Ctx.UserId })
    await Enqueue(Tx, Ctx.TenantId, "Application.NotifyDecision", { ApplicationId })
  })
}
```

`ConfirmPayment` runs inside the webhook transaction after the `ProcessedWebhooks` insert; a mismatch or a second payment never moves the status. `CitizenIdOf` maps the officer's account to their citizen record (null when none). The `ApplicationDecisions` row is the history entry for the decision transition. The notification job sends the decision and its reason text to the applicant only.

Other stacks: the same guarded updates; a BPM engine may route work, but the guards and the decision rows stay in the database.

## Verify

- [ ] `[M]` No endpoint moves an application out of `AwaitingPayment` except a verified, amount-matching payment.
- [ ] `[M]` A rejection without a catalogue code and text is refused; every decision row has a reason and a legal reference.
- [ ] `[S]` A fee change after submission does not change the amount due.
- [ ] `[S]` A second payment for one application triggers one refund job.
- [ ] `[S]` `DueOn` skips Friday, Saturday and holidays on the agency calendar.
- [ ] `[A]` Published processing statistics match the stored timestamps for a seeded month.

## Pitfalls

- **Fee looked up at payment time** → applicants pay a price they never saw → frozen fee lines at submit.
- **Review queue that includes unpaid applications** → work done for free, fee never collected → `Paid` only.
- **Free-text-only decisions** → no consistent reasons, appeals impossible to judge → catalogue code plus text and reference.
- **Status column editable in the admin panel** → decisions with no history → guarded transitions only.

## Related

`backend/workflows/state-machines.md` · `backend/workflows/multi-step-submissions-review.md` · `domains/payments-egypt/fawry-reference-pay.md` · `backend/workflows/sla-timers.md` · `domains/government/licences-permits-renewals.md` · `backend/data/effective-dating.md`
