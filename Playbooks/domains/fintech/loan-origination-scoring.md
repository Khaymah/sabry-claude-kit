# Loan origination and credit scoring

- **Situation:** customers apply for a loan or a credit limit in the app: income and obligations, credit-bureau (i-Score) pull with consent, automatic approve or decline, refer to a credit officer, affordability ("نسبة عبء الدين"), offer with amount, tenor and rate, the customer accepts with OTP, "ليه اترفضت", one person applying from several accounts.
- **Skip when:** a third-party BNPL provider decides (`domains/fintech/bnpl-providers.md`). What happens after acceptance: the limit is `domains/fintech/credit-limits.md`, the schedule `domains/fintech/interest-schedules.md` and `domains/fintech/installments.md`, the microfinance lifecycle `domains/fintech/microfinance-loans.md`.
- **Decision:** an application moves through a guarded state machine; scoring is a pure, versioned function of an input snapshot stored with the decision (knock-out rules, then a scorecard, then affordability), every decision and officer override is an insert-only row with reason codes, and an offer is a stored, expiring row that the customer accepts exactly once, creating the loan in the same transaction. Cut-offs, debt-burden caps, rate bands and bureau usage are dated configuration rows confirmed with the owner's credit committee and compliance officer against current CBE/FRA rules; names and codes the project uses win, while snapshots, versioning, one open application per identity and once-only acceptance stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff decide on a form; the system enforces states, limits and audit |
| Standard | Automatic decision with knock-outs, scorecard, affordability, bureau pull, referral queue, offers |
| Advanced | Champion/challenger models, shadow scoring, periodic re-scoring, portfolio monitoring of decisions |

## Rules

### Minimum — always, never cut

- `LoanApplications (Id, TenantId, CustomerId, IdentityKey, ProductId, RequestedMinor, Count, Status, Version)`; statuses `Submitted → Scoring → Approved | Declined | Referred → Offered → Accepted | Expired | Withdrawn`, each move a conditional `UPDATE … WHERE "Status" = <expected>`.
- One open application per product per identity: partial unique `(TenantId, ProductId, IdentityKey) WHERE "Status" IN ('Submitted','Scoring','Approved','Referred','Offered')`, where `IdentityKey` is the keyed national ID hash (`domains/egypt/national-id.md`), so a second account of the same person hits it too.
- Requested amount, count and declared income are validated at the edge (positive integers in piasters, product min and max, count in the product's list); otherwise `400 VALIDATION_FAILED` with `Details`.
- `CreditDecisions (ApplicationId, RulesVersion, InputsSnapshot, InputsHash, Score, Band, Outcome, ReasonCodes, ApprovedMinor, AnnualRateBps, DecidedBy)` insert-only. An officer override is a new row with `DecidedBy`, a mandatory reason, and the `Credit.Override` permission up to the officer's authority amount (`backend/auth/rbac.md`).
- Scoring is a pure function `(Inputs, Rules) → Decision`, so re-running a stored snapshot with its version reproduces the decision.
- Fields that encode protected traits (gender digit and governorate in the national ID, religion) are excluded from the scorecard unless the owner's lawyer approves their use in writing.
- The customer sees a generic decline category; detailed reason codes stay internal.

### Standard — adds

- Order: knock-outs (KYC level, age from the national ID against the Cairo date, sanctions hold, block list, active default or write-off at the bureau), then the scorecard points into a band, then affordability, then the offer from the band's rate row.
- Affordability in integers: `DebtBurdenBps = (ExistingMonthlyMinor + NewInstallmentMinor) × 10,000 / MonthlyIncomeMinor`, compared with the product's dated cap; the maximum offer is the largest principal whose annuity payment fits, found by integer binary search over `DecliningAnnuity` (`domains/fintech/interest-schedules.md`), rounded down to the product's step (for example 100.00).
- Bureau pulls need a stored consent row (text version, time, channel) first; the call runs outside any transaction from a job, the report reference and the extracted fields are stored, the raw report never enters logs. A report younger than the product's reuse window is reused. A bureau timeout sends the application to `Referred`, never to `Declined`.
- Offers: `LoanOffers (ApplicationId, AmountMinor, Count, AnnualRateBps, FeeMinor, Schedule, ExpiresAt)`; acceptance is OTP-confirmed (`backend/auth/otp.md`), takes an idempotency key, and in one transaction flips the offer `Open → Accepted`, creates the loan or the credit line draw (`domains/fintech/credit-limits.md`), and stores the e-signed contract version.
- Referred applications sit in a queue with an SLA timer (`backend/workflows/sla-timers.md`); an expired referral is withdrawn with a notice, never approved by default.

### Advanced — adds

- A challenger rules version runs in shadow on every application and its decision is stored but not acted on; promotion is a dated version change.
- Approved books are tracked by vintage (month of approval) and band to recalibrate cut-offs; recalibration creates a new version, never edits old decisions.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Income 10,000.00/month, existing installments 2,000.00, cap 50% (dated row) | Room 3,000.00 a month; at 24% declining over 12 months with a 100.00 step the maximum principal is 31,700.00 (payment 2,997.54; 31,800.00 would need 3,007.00) |
| Monthly income `0` or missing | Knock-out `IncomeMissing` → `Declined` (or `Referred` per product); never a division by zero |
| Bureau call times out or returns 5xx | `Referred` with reason `BureauUnavailable`; retried by the job; never declined for our outage |
| Rules version changes between offer and acceptance; or the customer accepts after `ExpiresAt` | Offer honoured until `ExpiresAt` and the loan stores the offer's version; after expiry `409 OFFER_EXPIRED` and a new application or re-offer is needed |
| Officer with an authority of 50,000.00 overrides a decline to 80,000.00 | `403 OVERRIDE_ABOVE_AUTHORITY`; the decision row is not written |
| Attacker takes over an account (new phone, new device) and applies for the maximum loan to cash out to a wallet | Phone or device changed within the configured days sends the application to `Referred`; the disbursement wallet must be the one verified at KYC (`security/account-takeover-signals.md`) |
| One person applies from three accounts or two tenants' apps the same day, or splits the amount into several small loans | Same `IdentityKey`: the partial unique index refuses a second open application in the tenant; exposure per identity sums all active loans before the offer; bureau inquiries reveal other lenders |
| Accept request replayed, or the accepted amount edited in the body | Same key replays the first result; the loan always uses the stored offer's amount, count and rate, never the body |
| Credit officer of tenant A opens an application of tenant B | `404 APPLICATION_NOT_FOUND`; every query filters by `TenantId` |
| Data at 100×: 20,000 applications an hour | Scoring is in-memory on the snapshot (rules cached per version); bureau calls go through a rate-limited queue; the referral queue is keyset-paged on `(TenantId, Status, CreatedAt, Id)` |
| Twice / parallel: customer taps accept on two devices | Conditional `UPDATE … WHERE "Status" = 'Open'` on the offer: one loan; the other gets the replay or `409 OFFER_NOT_OPEN` |
| Applications decided before snapshots were stored | Kept as they are with `RulesVersion` = `legacy`; never re-scored to fill the gap |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function MaxAffordablePrincipal(RoomMinor: bigint, AnnualBps: bigint, Count: number, PeriodsPerYear: bigint, ProductMaxMinor: bigint, StepMinor: bigint) {
  if (RoomMinor <= 0n) return 0n
  let Low = 0n
  let High = ProductMaxMinor
  while (Low < High) {
    const Mid = (Low + High + 1n) / 2n
    const First = DecliningAnnuity(Mid, AnnualBps, Count, PeriodsPerYear)
    const Worst = First.reduce((Max, L) => (L.AmountMinor > Max ? L.AmountMinor : Max), 0n)
    if (Worst <= RoomMinor) Low = Mid
    else High = Mid - 1n
  }
  return (Low / StepMinor) * StepMinor
}

export async function AcceptOffer(TenantId: string, CustomerId: string, OfferId: string, Key: string) {
  return db.transaction(async (Tx) => {
    const [Offer] = await Tx.update(LoanOffers).set({ Status: "Accepted", AcceptKey: Key, AcceptedAt: sql`now()` })
      .where(and(eq(LoanOffers.Id, OfferId), eq(LoanOffers.TenantId, TenantId), eq(LoanOffers.CustomerId, CustomerId), eq(LoanOffers.Status, "Open"), gt(LoanOffers.ExpiresAt, sql`now()`)))
      .returning()
    if (!Offer) {
      const [Row] = await Tx.select().from(LoanOffers).where(and(eq(LoanOffers.Id, OfferId), eq(LoanOffers.TenantId, TenantId), eq(LoanOffers.CustomerId, CustomerId)))
      if (!Row) throw new AppError("OFFER_NOT_FOUND", 404)
      if (Row.Status === "Accepted" && Row.AcceptKey === Key) return { LoanId: Row.LoanId }
      throw new AppError(Row.Status === "Open" ? "OFFER_EXPIRED" : "OFFER_NOT_OPEN", 409)
    }
    const LoanId = await CreateLoanFromOffer(Tx, TenantId, Offer)
    await Tx.update(LoanOffers).set({ LoanId }).where(and(eq(LoanOffers.Id, Offer.Id), eq(LoanOffers.TenantId, TenantId)))
    return { LoanId }
  })
}
```

`DecliningAnnuity` is `domains/fintech/interest-schedules.md`; payments in a declining schedule differ only by the rounding remainder, so the largest one is checked. `CreateLoanFromOffer` builds the schedule from the offer's stored values and calls the credit-line draw. The binary search was run against `DecliningAnnuity` to confirm the result's payment never exceeds the room.

Other stacks: the same snapshot-plus-version decision table and a guarded offer update.

## Verify

- [ ] `[M]` Two parallel applications by the same national ID from two accounts: one is refused by the partial unique index.
- [ ] `[M]` Re-running a stored snapshot with its rules version gives the same outcome and score.
- [ ] `[M]` An override above the officer's authority returns `403 OVERRIDE_ABOVE_AUTHORITY`.
- [ ] `[S]` A bureau timeout ends in `Referred`, not `Declined`.
- [ ] `[S]` Accepting twice in parallel creates one loan.
- [ ] `[A]` A shadow version's decisions are stored and never change the outcome.

## Pitfalls

- **Scoring reads live data at decision time without storing it** → a decline cannot be explained or reproduced → store the input snapshot and version.
- **Affordability with floats or a rate formula inverted by hand** → offers a piaster over the cap → integer binary search on the real schedule.
- **Uniqueness per account** → one person stacks loans from several accounts → identity key.
- **Declining on bureau outage** → good customers lost to our incident → refer and retry.

## Related

`domains/fintech/credit-limits.md` · `domains/fintech/interest-schedules.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/egypt/national-id.md` · `security/account-takeover-signals.md` · `backend/workflows/sla-timers.md` · `backend/data/audit-log.md`
