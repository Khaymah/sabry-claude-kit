# Endorsements and renewals

- **Situation:** changing a policy mid-term (ملحق: add a driver, change the car, raise the sum insured, add a member), cancelling a policy and refunding the unused premium, "the client wants to cancel after 5 months", renewing next year (تجديد), no-claims discount on renewal, a back-dated change, two staff editing the same policy.
- **Skip when:** the policy is a one-off with no mid-term changes (single-trip travel) and renewals are new sales; the first issue of a policy is `domains/insurance/policies-quotes.md`.
- **Decision:** every mid-term change is an endorsement that issues a new immutable `PolicyVersions` row (`VersionNo + 1`, `Kind`, `EffectiveAt`, the full new state, and the premium it charges or returns), never an update of an issued version; the premium movement is `(new annual net − old annual net) × remaining days ÷ term days` in integer piasters, rounded half away from zero once per version, with charges recomputed on the movement from dated rows. A renewal is a new policy term re-rated and re-underwritten under the rules in force, starting exactly at the old `ExpiryAt`. The rounding rule, short-period scale, refund rules and codes the owner, wording or project state win; immutability, the version guard and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Few changes a month, cancellation with pro-rata refund, manual renewals |
| Standard | Many endorsements, back-dated changes with approval, renewal offers by a job, NCD |
| Advanced | Out-of-sequence endorsements re-rated automatically, fleet policies with hundreds of vehicles |

## Rules

### Minimum — always, never cut

- `PolicyVersions(TenantId, PolicyId, VersionNo, Kind ('New','Endorsement','Cancellation','Reinstatement'), EffectiveDate date, EffectiveAt, ExpiryAt, SumInsuredMinor, AnnualNetMinor, NetPremiumMinor, GrossPremiumMinor, Reason, IssuedBy)`, unique `(TenantId, PolicyId, VersionNo)`; a trigger rejects `UPDATE` and `DELETE`. `NetPremiumMinor` is what this version charges (negative for a return premium).
- The version in force at an instant is the highest `VersionNo` with `EffectiveAt <= instant`, before the policy's `ExpiryAt`; claims read that version (`domains/insurance/claims-workflow.md`).
- Pro-rata, stated exactly: `TermDays = days(InceptionDate, ExpiryDate)`, `RemainingDays = days(EffectiveDate, ExpiryDate)`, both Cairo calendar dates, expiry exclusive; `Movement = round_half_away_from_zero((NewAnnualNet − OldAnnualNet) × RemainingDays / TermDays)`. One function, used everywhere.
- Charges on a movement come from the `ChargeRates` row in force on the effective date; a charge marked non-refundable (issue fee, often stamp duty: the accountant confirms each) is not returned on a negative movement.
- The policy row carries `CurrentVersionNo`; an endorsement locks the policy (`FOR UPDATE`, tenant in the `WHERE`) and requires the `VersionNo` the user saw → else `409 EDIT_CONFLICT` with the current version.
- An effective date outside `[InceptionDate, ExpiryDate)` → `409 OUTSIDE_TERM`; earlier than the current version's effective date → `409 ENDORSEMENT_OUT_OF_SEQUENCE` (Advanced handles it).
- Back-dated effective date (before today in Cairo) needs an approval reference, and is refused while any claim on the policy has `LossAt >= EffectiveAt` → `409 CLAIM_AFTER_EFFECTIVE_DATE`; this stops "add the driver who just crashed".
- Cancellation is a version of `Kind = 'Cancellation'` with `ExpiryAt` moved to the cancellation instant. Insurer-initiated: pro-rata refund. Client-initiated: the wording's short-period scale, a dated table `ShortPeriodScale(ProductCode, MaxDaysInForce, RetainedBps, ValidFrom)`. A term with a paid or open claim, or a total loss, refunds nothing unless the wording says otherwise (confirm with the owner).

### Standard — adds

- Changes that alter the risk (vehicle, sum insured up, new driver) run the rule set on an endorsement quote first (`domains/insurance/underwriting-rules.md`).
- Endorsement documents get `EndorsementNo` per policy from `NextNumber`, last in the transaction; the PDF and the commission movement go through the Outbox (`domains/insurance/broker-commissions.md`).
- A positive movement is billed at once or spread over unpaid installments; a negative one reduces unpaid installments from the last, then is refunded (`domains/insurance/premium-installments.md`). One rule, chosen by the owner.
- Renewal job: for active policies whose `ExpiryAt` falls in the renewal window (owner's days, e.g. 45), create a renewal quote with `RenewalOfId`, unique `(TenantId, RenewalOfId)`; NCD updated from this term's claims; the client accepts and pays before `ExpiryAt`, else the policy lapses. Never auto-issue a renewal without consent and payment unless the contract says so.
- The renewed term starts at the old `ExpiryAt` exactly: no gap, no overlap.

### Advanced — adds

- Out-of-sequence endorsement: insert the new version at its earlier date and re-issue every later version as a new row recomputed on the new base, the replaced rows flagged `Superseded`; the net of all movements equals what a fresh sequence would charge.
- Fleet policies: one version per change batch, vehicles as version lines, movement per line summed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Annual net 12,000.00 → 15,000.00 effective 1 Sep 2026, term 1 Mar 2026 – 1 Mar 2027 | `TermDays` 365, `RemainingDays` 181, movement `300000 × 181 / 365 = 148,767.12` → 148,767 piasters |
| Insurer cancels the same term on 1 Sep 2026, net 12,000.00, no claims | Refund `1200000 × 181 / 365` → 595,068 piasters plus refundable charges; non-refundable charges kept |
| Client cancels after 40 days, scale row "≤ 60 days in force: retain 3,000 bps" | Refund = net − 30% of the annual net; the scale row used is stored on the version |
| Driver added with effective date three days ago, a claim with loss two days ago exists | `409 CLAIM_AFTER_EFFECTIVE_DATE` |
| Effective date 1 Mar 2027 on a policy expiring 1 Mar 2027 | `409 OUTSIDE_TERM` (expiry is exclusive) |
| Version 3 effective 1 June, staff enters a change effective 1 May | Standard: `409 ENDORSEMENT_OUT_OF_SEQUENCE { CurrentEffectiveDate }`; staff issue it effective 1 June or later and any premium for May goes through an underwriter-approved manual adjustment version; nothing is re-priced silently |
| Loss at 10:00 on the day an endorsement adding a driver takes effect (00:00 Cairo) | The claim reads version 2: the driver is covered |
| Leap-year term (29 Feb 2028 – 1 Mar 2029) | `TermDays` 366 from the stored dates, never a fixed 365 |
| Endorsement request for another tenant's policy | `404 POLICY_NOT_FOUND`; nothing locked |
| Data at 100×: 1M active policies, daily renewal job | Partial index `(TenantId, ExpiryAt) WHERE "Status" = 'Active'`; chunks of 1,000 with `FOR UPDATE SKIP LOCKED`; rating outside any long transaction |
| Twice / parallel: two staff endorse the same policy | Both send `VersionNo` 2; the first creates 3, the second gets `409 EDIT_CONFLICT` with version 3 |
| Twice / parallel: the renewal job runs twice the same day | Unique `(TenantId, RenewalOfId)`: one renewal quote |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CairoDays = (From: string, To: string) => (Date.parse(`${To}T00:00:00Z`) - Date.parse(`${From}T00:00:00Z`)) / 86_400_000

export function ProRataMinor(AnnualDeltaMinor: bigint, RemainingDays: number, TermDays: number) {
  if (!Number.isInteger(RemainingDays) || !Number.isInteger(TermDays) || TermDays < 1 || RemainingDays < 0 || RemainingDays > TermDays) throw new AppError("OUTSIDE_TERM", 409)
  const N = AnnualDeltaMinor * BigInt(RemainingDays)
  const D = BigInt(TermDays)
  const R = ((N < 0n ? -N : N) * 2n + D) / (2n * D)
  return N < 0n ? -R : R
}

export async function Endorse(TenantId: string, UserId: string, PolicyId: string, SeenVersionNo: number, C: { EffectiveDate: string; AnnualNetMinor: bigint; SumInsuredMinor: bigint; Reason: string; BackdateApproved: boolean }) {
  return Db.transaction(async (Tx) => {
    const [P] = await Tx.select().from(Policies).where(and(eq(Policies.TenantId, TenantId), eq(Policies.Id, PolicyId))).for("update")
    if (!P || !P.InceptionDate || !P.ExpiryDate || !P.TermDays) throw new AppError("POLICY_NOT_FOUND", 404)
    if (P.Status !== "Active") throw new AppError("INVALID_TRANSITION", 409, { Current: P.Status })
    if (P.CurrentVersionNo !== SeenVersionNo) throw new AppError("EDIT_CONFLICT", 409, { CurrentVersionNo: P.CurrentVersionNo })
    const [Cur] = await Tx.select().from(PolicyVersions).where(and(eq(PolicyVersions.TenantId, TenantId), eq(PolicyVersions.PolicyId, PolicyId), eq(PolicyVersions.VersionNo, P.CurrentVersionNo)))
    if (C.EffectiveDate < P.InceptionDate || C.EffectiveDate >= P.ExpiryDate) throw new AppError("OUTSIDE_TERM", 409)
    if (C.EffectiveDate < Cur.EffectiveDate) throw new AppError("ENDORSEMENT_OUT_OF_SEQUENCE", 409, { CurrentEffectiveDate: Cur.EffectiveDate })
    const EffectiveAt = sql`(${C.EffectiveDate}::date)::timestamp AT TIME ZONE 'Africa/Cairo'`
    const [Clash] = await Tx.select({ Id: Claims.Id }).from(Claims).where(and(eq(Claims.TenantId, TenantId), eq(Claims.PolicyId, PolicyId), gte(Claims.LossAt, EffectiveAt))).limit(1)
    if (Clash) throw new AppError("CLAIM_AFTER_EFFECTIVE_DATE", 409)
    const [Past] = await Tx.execute<{ Past: boolean }>(sql`SELECT ${C.EffectiveDate}::date < (now() AT TIME ZONE 'Africa/Cairo')::date AS "Past"`)
    if (Past.Past && !C.BackdateApproved) throw new AppError("BACKDATE_NEEDS_APPROVAL", 409)
    const Movement = ProRataMinor(C.AnnualNetMinor - Cur.AnnualNetMinor, CairoDays(C.EffectiveDate, P.ExpiryDate), P.TermDays)
    const VersionNo = P.CurrentVersionNo + 1
    const [V] = await Tx.insert(PolicyVersions).values({ TenantId, PolicyId, VersionNo, Kind: "Endorsement", EffectiveDate: C.EffectiveDate, EffectiveAt, ExpiryAt: Cur.ExpiryAt,
      SumInsuredMinor: C.SumInsuredMinor, AnnualNetMinor: C.AnnualNetMinor, NetPremiumMinor: Movement, GrossPremiumMinor: Movement, Reason: C.Reason, IssuedBy: UserId }).returning({ Id: PolicyVersions.Id })
    await Tx.update(Policies).set({ CurrentVersionNo: VersionNo }).where(and(eq(Policies.TenantId, TenantId), eq(Policies.Id, PolicyId), eq(Policies.CurrentVersionNo, SeenVersionNo)))
    await Enqueue(Tx, TenantId, "PolicyVersionIssued", { PolicyVersionId: V.Id, MovementMinor: Movement.toString() })
    return { VersionNo, MovementMinor: Movement }
  })
}
```

`EffectiveDate` is validated as a real `YYYY-MM-DD` and `Reason` as 1–500 characters at the edge. The example leaves charges out: the caller adds `PremiumCharges` rows for the movement and sets `GrossPremiumMinor` in the same transaction, from the rates in force on `EffectiveDate`. `BackdateApproved` comes from a consumed approval (`backend/workflows/approvals.md`), never from the request body.

Other stacks: identical arithmetic in any language with integer types; never a decimal "daily rate" multiplied out.

## Verify

- [ ] `[M]` An `UPDATE` on an issued `PolicyVersions` row fails at the database.
- [ ] `[M]` The 181/365 example gives 148,767 piasters; a negative movement rounds symmetrically.
- [ ] `[M]` A back-dated endorsement with a later claim is refused.
- [ ] `[S]` Two parallel endorsements with the same seen version: one 200, one 409.
- [ ] `[S]` The renewal job run twice creates one renewal quote; the renewed term starts at the old `ExpiryAt`.
- [ ] `[A]` An out-of-sequence change re-issues later versions and the movements sum to a fresh sequence's total.

## Pitfalls

- **Daily rate `Premium / 365` as a float times days** → piaster drift and 365 in leap years → one integer expression over stored `TermDays`.
- **Editing the policy row for an endorsement** → claims and commissions see a state that never existed on the loss date → new version.
- **Renewal copied from last year's premium** → old rules and a lost NCD change → re-rate under the rule set in force.
- **Cancellation refund including stamp duty** → refunding tax already due → refundable flag per charge, confirmed by the accountant.

## Related

`domains/insurance/policies-quotes.md` · `domains/insurance/premium-installments.md` · `domains/insurance/claims-workflow.md` · `domains/insurance/broker-commissions.md` · `domains/billing/proration.md` · `backend/data/concurrency.md` · `backend/workflows/scheduled-jobs.md`
