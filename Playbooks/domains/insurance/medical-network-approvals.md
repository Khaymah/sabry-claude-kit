# Medical network and pre-approvals (insurer or TPA side)

- **Situation:** a health insurer or TPA (شركة ادارة نفقات طبية) with a network of hospitals, clinics, labs and pharmacies, contracted price lists per provider, pre-authorisation requests (طلب موافقة) from providers, member eligibility and benefit limits (سقف سنوي، نسبة تحمل، فترة انتظار), approvals that expire, providers billing more than approved, "the member's card was used at two hospitals the same day".
- **Skip when:** the app is the clinic or hospital asking for approval and billing the insurer (`domains/healthcare/insurance-claims.md`); employer HR enrolling staff in a plan (`domains/hr/medical-insurance-benefits.md`).
- **Decision:** a pre-authorisation is decided against the member's eligibility on the **service date**, the benefit table of the policy version in force then (category limit, co-insurance in bps, waiting period, exclusions) and the provider's dated contract tariff; an approval **holds** the approved payer amount on the member's `BenefitUsage` row under a row lock in the same transaction, the provider's claim converts the hold into usage up to the approval and the tariff, and expiry releases it. Limits, waiting periods, co-insurance and emergency rules are the wording's and the contracts'; codes and statuses are defaults when the project has none; the lock, the service-date rule, health-data access control and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One network, approvals by phone or portal, annual limit only |
| Standard | Provider portal, tariffs per provider, category sub-limits, waiting periods, holds and expiry, medical reviewers with limits |
| Advanced | Thousands of requests a day, automated approval rules for routine services, utilisation and provider-pattern fraud reports |

## Rules

### Minimum — always, never cut

- Eligibility on the service date: `Members(TenantId, PolicyId, MemberNo, NationalIdHash, ValidFrom, ValidTo)` with `ValidFrom <= ServiceDate < ValidTo` (Cairo dates); a member removed when the employee left is not eligible from the removal date, card in hand or not → `Rejected` `NOT_ELIGIBLE`.
- `BenefitUsage(TenantId, MemberId, PolicyId, Category, LimitMinor, UsedMinor, HeldMinor)` with `CHECK ("UsedMinor" + "HeldMinor" <= "LimitMinor" AND "UsedMinor" >= 0 AND "HeldMinor" >= 0)`; the annual overall limit is its own `Category = 'Overall'` row; an approval locks the category row and the overall row (`ORDER BY "Category"`, so two approvals never deadlock), grants `min(payer share, the smaller LimitMinor − UsedMinor − HeldMinor)` and raises `HeldMinor` on both by exactly that.
- Payer share = `Allowed − floor(Allowed × CoInsuranceBps / 10000)` where `Allowed = min(requested, tariff price × quantity)`; the member's share is the rest; integer piasters (`backend/data/money.md`).
- `PreAuths(TenantId, ProviderId, MemberId, ServiceDate, Category, RequestedMinor, ApprovedMinor, Status, ValidUntil, ProviderRef)`: `Requested → Approved | PartiallyApproved | Rejected | Pended → Utilised | Expired | Cancelled`, every move a guarded update (`backend/workflows/state-machines.md`). Unique `(TenantId, ProviderId, ProviderRef)` so a provider's retry never makes two requests.
- Diagnoses and medical notes are health data: only medical reviewers of the tenant read them, every open is logged (`domains/healthcare/patient-records.md`), and they never appear in notifications, URLs or logs.
- A provider sees only its own requests; another provider's or tenant's request id → `404`. Member lookup at the provider needs card number plus national ID check; the response shows eligibility and limits, not other providers' visits.

### Standard — adds

- Tariffs: `ProviderTariffs(ProviderId, ServiceCode, PriceMinor, ValidFrom, ValidTo)`; the row in force on the service date is used, never today's.
- Waiting periods per category from the version (`ServiceDate < Member.ValidFrom + WaitingDays` → `Rejected` `WAITING_PERIOD`); pre-existing exclusions are clauses on the version (`domains/insurance/underwriting-rules.md`).
- Reviewer authority by amount and category (`backend/workflows/approvals.md`); above it the request is `Pended` for the next level, with the SLA clock running.
- Emergency admissions may be treated first; the provider requests within the wording's window (e.g. 24 or 48 hours, confirm) and a late request is `Pended` for review, not auto-rejected.
- Claim against an approval: payable = `min(PayerShare(min(billed, tariff × quantity)), ApprovedMinor)`; `HeldMinor` falls by the approved amount and `UsedMinor` rises by the payable amount in one statement; the claim then follows `domains/insurance/claims-workflow.md`.
- A job expires approvals past `ValidUntil` and releases their holds, in chunks, with the same guarded update.
- Out-of-network treatment is a member reimbursement claim at the out-of-network co-insurance, not a pre-auth.

### Advanced — adds

- Auto-approval for routine services (a lab panel under a set amount) with the rule id stored on the decision.
- Fraud and abuse signals: one member at several providers on the same day, a provider's average bill per diagnosis far above peers, repeated requests just under a reviewer's limit; flagged to review, never auto-rejected.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 50,000.00, used 45,000.00, held 3,000.00, payer share 4,000.00 | `PartiallyApproved` 2,000.00; held becomes 5,000.00; the member pays the rest |
| Category room 20,000.00 but overall annual room 1,500.00, payer share 4,000.00 | `PartiallyApproved` 1,500.00, held on both rows |
| Member from 1 Jan 2026, maternity waiting period 90 days, service 31 Mar 2026 | `Rejected` `WAITING_PERIOD` (31 Mar < 1 Jan + 90 = 1 Apr); a service on 1 Apr is eligible |
| Employee removed on the 15th, hospital visit on the 16th | `Rejected` `NOT_ELIGIBLE` |
| Tariff raised on 1 July, service on 30 June, request on 2 July | The 30 June tariff applies |
| Hospital bills 12,000.00, approved payer amount 10,000.00, co-insurance 1,000 bps | Payer share of 12,000.00 is 10,800.00; payable is capped at 10,000.00; the 800.00 is rejected as `ABOVE_APPROVAL` |
| Approval expired yesterday, service not done | Hold released by the job; a claim against it → `Rejected` `APPROVAL_EXPIRED`; the provider requests again |
| Co-insurance 20,000 bps or a negative request amount entered | `400 VALIDATION_FAILED` at the edge; the `CHECK` constraints reject it too |
| Provider portal requests another provider's pre-auth id | `404 PREAUTH_NOT_FOUND` |
| Data at 100×: 20,000 requests a day, 2M members | Eligibility by unique `(TenantId, MemberNo)`; usage rows by unique `(TenantId, MemberId, PolicyId, Category)`; reviewer queue partial index on `Pended`; no eligibility cache older than a few minutes |
| Twice / parallel: two hospitals request against the last 3,000.00 of the limit at once | The usage row lock serialises them: the first gets 3,000.00, the second 0 payer share (`Rejected` `LIMIT_EXHAUSTED`) |
| Twice / parallel: the provider's system retries the same request after a timeout | Unique `(TenantId, ProviderId, ProviderRef)`: the first request and its decision are returned |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function PayerShare(Allowed: bigint, CoInsuranceBps: number) {
  if (Allowed < 0n || !Number.isInteger(CoInsuranceBps) || CoInsuranceBps < 0 || CoInsuranceBps > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "CoInsuranceBps", Code: "out_of_range" }])
  return Allowed - (Allowed * BigInt(CoInsuranceBps)) / 10_000n
}

export async function HoldBenefit(Tx: TTx, TenantId: string, PreAuthId: string, MemberId: string, PolicyId: string, Category: string, Wanted: bigint) {
  const Rows = await Tx.select().from(BenefitUsage)
    .where(and(eq(BenefitUsage.TenantId, TenantId), eq(BenefitUsage.MemberId, MemberId), eq(BenefitUsage.PolicyId, PolicyId), inArray(BenefitUsage.Category, [Category, "Overall"])))
    .orderBy(BenefitUsage.Category).for("update")
  if (!Rows.some((R) => R.Category === Category)) throw new AppError("BENEFIT_NOT_COVERED", 409)
  const Room = Rows.map((R) => R.LimitMinor - R.UsedMinor - R.HeldMinor).reduce((A, B) => (A < B ? A : B))
  const Granted = Wanted <= 0n || Room <= 0n ? 0n : Wanted < Room ? Wanted : Room
  const Status = Granted === 0n ? "Rejected" : Granted < Wanted ? "PartiallyApproved" : "Approved"
  const Changed = await Tx.update(PreAuths).set({ Status, ApprovedMinor: Granted, Reason: Granted === 0n ? "LIMIT_EXHAUSTED" : null })
    .where(and(eq(PreAuths.TenantId, TenantId), eq(PreAuths.Id, PreAuthId), inArray(PreAuths.Status, ["Requested", "Pended"])))
    .returning({ Id: PreAuths.Id })
  if (!Changed.length) throw new AppError("ALREADY_DECIDED", 409)
  if (Granted > 0n) await Tx.update(BenefitUsage).set({ HeldMinor: sql`${BenefitUsage.HeldMinor} + ${Granted}` })
    .where(and(eq(BenefitUsage.TenantId, TenantId), inArray(BenefitUsage.Id, Rows.map((R) => R.Id))))
  return { Status, Granted }
}
```

The caller checks eligibility, waiting period and reviewer authority first, computes `Wanted` with `PayerShare` from the tariff in force on the service date, and runs `HoldBenefit` in the same transaction. Usage rows are created for each member and category (plus `Overall` when the plan has one) when the policy version is issued, so a missing category row means the category is not covered. `Category` is from the closed list of the plan, validated at the edge.

Other stacks: any claims platform works the same: one locked counter per member and category, holds separate from usage.

## Verify

- [ ] `[M]` Twenty parallel approvals against a limit with room for five never push `UsedMinor + HeldMinor` above `LimitMinor`.
- [ ] `[M]` A service dated after a member's removal is rejected even if requested earlier.
- [ ] `[M]` A provider cannot read another provider's request; reviewers' opens of diagnoses are logged.
- [ ] `[S]` Expiry releases exactly the held amount; a claim after expiry is rejected.
- [ ] `[S]` A claim above the approval pays at most the approved payer amount.
- [ ] `[A]` Auto-approved decisions store the rule id that approved them.

## Pitfalls

- **Limit checked by summing past claims, then approving** → two hospitals spend the same limit → locked usage row with holds.
- **Eligibility from the card, not the member record** → treatment after the employee left → service-date check on the record.
- **Today's tariff on a late claim** → overpaying old services → tariff on the service date.
- **Diagnosis text in SMS or logs** → health data leak → reviewers only, logged.

## Related

`domains/healthcare/insurance-claims.md` · `domains/insurance/claims-workflow.md` · `domains/insurance/underwriting-rules.md` · `domains/hr/medical-insurance-benefits.md` · `domains/healthcare/patient-records.md` · `backend/data/concurrency.md`
