# Shipment insurance and loss or damage claims

- **Situation:** declared value and an insurance or protection fee on shipments, lost or damaged parcel claims from merchants, compensation caps ("up to 5,000 EGP or the declared value"), evidence and deadlines, "the parcel arrived broken", "the parcel is lost, who pays", a lost parcel found after we paid, claims against a third-party insurer, "تعويض الشحنة".
- **Skip when:** a carrier carries the liability and we only forward the merchant's claim to its portal (store the carrier's claim id and status); a customer's refund for a damaged order is `domains/commerce/returns.md`; marketplace buyer–vendor disputes are `domains/marketplace/disputes.md`.
- **Decision:** liability is fixed at booking: the declared value (validated and capped), the coverage tier and its premium as a price line are stored on the delivery and never changed later; a claim is its own guarded state machine with stored deadlines, opened for loss only after the hub investigation declares the parcel `Lost`, and the payout is computed by one function as the least of declared value, proven value and the tier cap, minus the deductible, credited once per claim. Caps, windows, premiums and wording are dated contract data the owner confirms (selling insurance may need a licensed insurer: confirm with the owner's lawyer); one claim per delivery, one payout per claim and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Standard liability per the contract, claims logged and decided by hand, one payout each |
| Standard | Declared value with tiers and premium, claim windows, evidence rules, payout through the merchant ledger |
| Advanced | Third-party insurer recoveries, found-after-paid reversals, fraud scoring, second approval over a threshold |

## Rules

### Minimum — always, never cut

- Money in piasters (`backend/data/money.md`); `DeclaredValueMinor` 0 to 10^9, validated at the edge; for store orders it is derived from the order lines (goods value, without shipping), never typed higher than the order.
- Default (uninsured) liability, tier caps, premium basis points, minimum premium, deductible, excluded categories (cash, gold, documents, phones without IMEI) and claim windows are rows of a dated `CoveragePolicies` version per tenant or merchant contract; a delivery stores the `CoveragePolicyId` it was booked under.
- One live claim per delivery (partial unique `(TenantId, DeliveryId) WHERE "Status" <> 'Withdrawn'`); a second claim → `409 CLAIM_EXISTS` with the existing one.
- Claims move `Submitted → UnderReview → Approved → Paid`, or `UnderReview → Rejected`, or `Withdrawn` before a decision, by guarded updates; decisions record the decider, the reason and the evidence ids (`backend/data/audit-log.md`).
- Payout = `min(DeclaredValueMinor, ProvenMinor, TierCapMinor) − DeductibleMinor`, floored at 0, computed by one function; it is a credit entry on the merchant's ledger (`domains/marketplace/vendor-payouts.md` style) with unique `(TenantId, ReferenceType, ReferenceId)` (`ReferenceType = 'Claim'`), so it is paid once.
- Merchants see only their own claims; another merchant's or tenant's delivery or claim id → `404`.

### Standard — adds

- Premium = basis points of the declared value with the policy's minimum, an `Insurance` price line on the quote (`domains/logistics/zones-pricing.md`); its tax treatment is the accountant's call (`domains/billing/vat-egypt.md`).
- Loss: a claim can be opened only when the delivery has an open `Lost` investigation from `domains/logistics/hubs-line-haul-manifests.md`, or `PromisedBy + LossWaitDays` (default 7) passed with no scan; otherwise `409 CLAIM_TOO_EARLY` with the date it opens.
- Damage: within `DamageWindowHours` after `DeliveredAt` (default 48 h) with photos of the item and packaging; a note made at the door in the proof (`domains/logistics/proof-of-delivery.md`) is the strongest evidence; after the window → `409 CLAIM_WINDOW_CLOSED`.
- `ProvenMinor` comes from the merchant's purchase or sale invoice uploaded to private storage (`backend/files/uploads.md`), never from the claim form alone; partial damage pays the repair cost or the damaged lines.
- A parcel lost after the driver collected its COD is a cash case for `domains/logistics/cod-settlement.md` (shortage), not an insurance claim: rejected with reason `CashCase` and routed there.
- Claim deadlines (`RespondBy`, `DecideBy`) are stored timestamps acted on by a job (`backend/workflows/sla-timers.md`); the merchant is told each step through the outbox.

### Advanced — adds

- Found after paid: the parcel is delivered or returned to the merchant, and a `ClaimRecovery` debit entry reverses the payout (or the merchant keeps both only if the contract says so); never edit the original entry.
- Third-party insurer: our payout to the merchant and our recovery from the insurer are separate; `InsurerRecoveries(ClaimId, ClaimedMinor, RecoveredMinor, Status)` is a receivable reconciled against the insurer's statements.
- Payouts above a threshold need a second approver (`backend/workflows/approvals.md`); claim rates per merchant, per driver and per hub feed fraud review.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Declared 50,000.00, tier cap 20,000.00, invoice 48,000.00, deductible 0 | Payout 20,000.00; the claim screen shows which limit applied |
| Declared 3,000.00, invoice 1,800.00 | Payout 1,800.00 (proven value); declaring more than the goods never pays more |
| Store order of 2,000.00 booked with declared value 10,000.00 | `400 VALIDATION_FAILED` (`Details: [{ Field: "DeclaredValue", Code: "too_big", Params: { Max: 200000 } }]`) |
| Loss claim two days after pickup, parcel still moving between hubs | `409 CLAIM_TOO_EARLY` with the date the claim can open |
| Damage claim 60 h after delivery with a 48 h window | `409 CLAIM_WINDOW_CLOSED`; the decision is a support exception, audited, never a silent accept |
| Parcel lost after the driver marked it `Delivered` and collected 900.00 COD | Rejected as `CashCase`; the driver's ledger shortage flow handles the 900.00 |
| Lost parcel found and delivered a week after the payout | `ClaimRecovery` debit on the merchant ledger; claim history keeps both entries |
| Merchant B opens a claim on merchant A's tracking number | Lookup filters `TenantId` and `MerchantId` → `404` |
| Policy cap changed last month; the delivery was booked under the old version | Payout uses the delivery's `CoveragePolicyId`, not today's |
| Data at 100×: 5k claims a month, 50M deliveries | Claims indexed `(TenantId, MerchantId, Status, CreatedAt)`; the deadline job reads `(Status, DecideBy)` with a partial index on open claims; payouts are single ledger inserts |
| Twice / parallel: two staff approve the same claim | Guarded `UnderReview → Approved`; the second gets `409 CLAIM_NOT_OPEN`; the ledger's unique reference stops a second credit even if a code path slips |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ClaimPayout(DeclaredMinor: bigint, ProvenMinor: bigint, CapMinor: bigint, DeductibleMinor: bigint) {
  const Base = [DeclaredMinor, ProvenMinor, CapMinor].reduce((Min, V) => (V < Min ? V : Min))
  return Base > DeductibleMinor ? Base - DeductibleMinor : 0n
}

export async function ApproveClaim(Ctx: TCtx, ClaimId: string, ProvenMinor: bigint, Reason: string) {
  RequirePermission(Ctx, "Claims.Decide")
  if (ProvenMinor < 0n || ProvenMinor > 1_000_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ProvenMinor", Code: "out_of_range", Params: { Min: 0, Max: 1_000_000_000 } }])
  if (Reason.length < 3 || Reason.length > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "length", Params: { Min: 3, Max: 500 } }])
  return db.transaction(async (Tx) => {
    const [C] = await Tx.update(Claims).set({ Status: "Approved", ProvenMinor, DecidedBy: Ctx.UserId, DecisionReason: Reason })
      .where(and(eq(Claims.Id, ClaimId), eq(Claims.TenantId, Ctx.TenantId), eq(Claims.Status, "UnderReview")))
      .returning()
    if (!C) throw new AppError("CLAIM_NOT_OPEN", 409)
    const [P] = await Tx.select({ Cap: CoveragePolicies.TierCapMinor, Deductible: CoveragePolicies.DeductibleMinor, Declared: Deliveries.DeclaredValueMinor })
      .from(Deliveries).innerJoin(CoveragePolicies, and(eq(CoveragePolicies.Id, Deliveries.CoveragePolicyId), eq(CoveragePolicies.TenantId, Ctx.TenantId)))
      .where(and(eq(Deliveries.Id, C.DeliveryId), eq(Deliveries.TenantId, Ctx.TenantId)))
    const Amount = ClaimPayout(P.Declared, ProvenMinor, P.Cap, P.Deductible)
    await Tx.update(Claims).set({ ApprovedMinor: Amount }).where(and(eq(Claims.Id, C.Id), eq(Claims.TenantId, Ctx.TenantId)))
    if (Amount > 0n) await Enqueue(Tx, Ctx.TenantId, "CreditMerchantClaim", { ClaimId: C.Id, MerchantId: C.MerchantId, AmountMinor: Amount.toString() })
    return { ...C, ApprovedMinor: Amount }
  })
}
```

The credit job writes the merchant ledger entry with `ReferenceType = 'Claim'` and `ReferenceId = ClaimId` under a unique index, then moves the claim to `Paid`; a retried job hits the unique key and does nothing. Amounts travel as strings in job payloads (JSON has no `bigint`). Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables; `ClaimPayout` was run with Bun on the first two rows and the Verify cases.

Other stacks: the same guarded transition and pure payout function in any ORM.

## Verify

- [ ] `[M]` `ClaimPayout(5_000_000n, 4_800_000n, 2_000_000n, 0n)` returns `2_000_000n`; with a deductible above the base it returns `0n`.
- [ ] `[M]` A second claim on the same delivery returns `409 CLAIM_EXISTS`.
- [ ] `[S]` A loss claim before the hub marks the parcel `Lost` returns `409 CLAIM_TOO_EARLY`.
- [ ] `[S]` Two parallel approvals create one ledger credit.
- [ ] `[A]` A found-after-paid parcel produces one `ClaimRecovery` debit and the claim shows both entries.

## Pitfalls

- **Paying the declared value as typed** → merchants over-declare to profit from losses → least of declared, proven and cap.
- **Customers or merchants marking a parcel lost** → claims on parcels still in a hub → open only after the hub investigation or the wait days.
- **Using today's cap for an old shipment** → payouts that differ from what the merchant bought → booked policy version.
- **Calling it "insurance" without a licensed insurer** → regulatory exposure → wording and model confirmed by the owner's lawyer.

## Related

`domains/logistics/hubs-line-haul-manifests.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/cod-settlement.md` · `domains/logistics/zones-pricing.md` · `domains/marketplace/vendor-payouts.md` · `backend/workflows/approvals.md` · `backend/workflows/sla-timers.md` · `backend/data/money.md`
