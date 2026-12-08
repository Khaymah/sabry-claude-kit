# Real-estate sale contracts

- **Situation:** sale contracts (عقد بيع) for units: drafts and versions, sending for signature, the signed state, addenda (ملحق), ownership transfer (تنازل), cancellation (فسخ / الغاء التعاقد) and what the buyer gets refunded.
- **Skip when:** the contract is a PDF stored for reference and nothing in the app depends on its terms or status.
- **Decision:** a contract is a header plus immutable `ContractVersions`; only a draft version is editable, signing freezes it forever, and every later change (addendum, transfer, cancellation) is a new version or a new linked record. A cancellation computes the refund from the cancellation policy snapshotted on the signed version and from cleared payments only. Statuses, penalty percentages and refund timelines the owner or the contract states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Contracts generated and signed on paper, status tracked in the app |
| Standard | Versions, addenda, cancellation with computed refund, ownership transfers |
| Advanced | E-signature provider, many co-buyers, regulatory registration, refund schedules over months |

## Rules

### Minimum — always, never cut

- `Contracts (TenantId, UnitId, Number, Status, CurrentVersionId)` and `ContractVersions (ContractId, VersionNo, Terms jsonb, PriceMinor, PlanSnapshot, CancellationPolicy, Parties, DocumentHash, Status)`, unique `(TenantId, ContractId, VersionNo)`.
- Status: `Draft → PendingSignature → Signed → (Amended) → Cancelled | Completed`. Every change is a guarded `UPDATE … WHERE "Status" = <expected>`; an illegal or lost-race move is `409` (`domains/commerce/order-state-machine.md`).
- A version in `PendingSignature` or `Signed` is never updated: any edit attempt is `409 CONTRACT_LOCKED`. Enforce it with a trigger or a `WHERE "Status" = 'Draft'` on every version update, not only in the UI.
- Signing stores the rendered document's SHA-256 (`DocumentHash`), the signer ids and the signed time; the stored PDF is the one whose hash matches.
- Contract numbers come from a counter row per tenant (and project, if the owner wants), incremented in the signing transaction; never `MAX + 1` (`backend/data/concurrency.md`).
- One live contract per unit: partial unique index `(TenantId, UnitId) WHERE "Status" IN ('PendingSignature','Signed','Amended')`.

### Standard — adds

- An addendum is a new version with `PreviousVersionId`, its own signature and a diff summary; the price or plan changes only through it, and the payment plan is rescheduled from it (`domains/real-estate/payment-plans.md`).
- Ownership transfer: a new version with the new party, a transfer fee line, and the old buyer's signature too; payments made so far stay on the contract, not on the person.
- Cancellation request → `CancellationRequests (ContractId, Reason, RequestedBy, Status)`; one open request per contract (partial unique index).
- Refund = cleared payments toward the price − penalty from the snapshotted policy (bps of price or of paid, the policy says which) − non-refundable fees; floored at zero. The maintenance deposit follows its own rule. Uncleared cheques are returned, not refunded.
- The refund is a set of `Refunds` rows on a schedule the policy states (lump sum or installments) with idempotent payouts (`backend/data/money.md`, `backend/reliability/idempotency.md`).
- Cancellation completes in one transaction: contract `Cancelled`, unit back to `Available` with a `Resale` flag (`domains/real-estate/units-inventory.md`), open installments `Cancelled`, a `ContractCancelled` outbox row for commission clawback (`domains/real-estate/broker-commissions.md`).
- Every state change and every viewed or downloaded signed document is audited (`backend/data/audit-log.md`). Confirming a cancellation needs the `contracts.cancel` permission, checked on the server; the requester cannot confirm his own request.
- Signed documents are served by a short-lived signed URL issued only after the tenant check and, for buyers, a party check; never a public or guessable path.

### Advanced — adds

- E-signature: the provider's envelope id is unique; the signed callback is idempotent and verified, and the returned document hash must match the version's hash or the contract stays `PendingSignature`.
- Co-buyers: each party's signature is a row; the version becomes `Signed` only when all required rows exist, in the transaction of the last one.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sales edits the price on a `Signed` version | `409 CONTRACT_LOCKED`; the path is an addendum |
| Draft edited while the customer is reviewing an older render | The signature call sends the `VersionNo` it signs; a mismatch is `409 VERSION_CHANGED` |
| Cancellation of a contract paid 1,000,000 under a snapshotted policy of 10% of paid as penalty | Refund 900,000.00 EGP; penalty and refund are rows; maintenance deposit handled separately |
| Two cheques uncleared at cancellation | Not part of the refund; they are returned to the buyer and their rows set `Returned` |
| Penalty larger than what was paid | Settlement row records the penalty and a refund of 0; no zero-amount refund row; the remainder is not invoiced unless the policy says so |
| Contract signed in 2023 under an older policy | The 2023 snapshot applies, never today's policy |
| Cancellation after handover | `409` by default; only the owner's stated rule enables it |
| Signed callback arrives twice from the e-sign provider | Second is a no-op on the unique envelope id; `200` |
| Data at 100×: 50,000 contracts with 4 versions each | Versions read by `(ContractId, VersionNo)`; lists show the header only; documents fetched on demand |
| Staff of tenant B sends tenant A's contract id | The tenant-filtered update matches nothing and the existence check finds nothing: `404 CONTRACT_NOT_FOUND` |
| Twice / parallel: two staff press "confirm cancellation" | Guarded `UPDATE … WHERE "Status" IN ('Signed', 'Amended')`: one cancels, the other gets 409; one refund, one unit release |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ComputeRefund(Policy: TCancellationPolicy, PriceMinor: bigint, ClearedPaidMinor: bigint, NonRefundableMinor: bigint) {
  const Base = Policy.PenaltyBase === "Price" ? PriceMinor : ClearedPaidMinor
  const Penalty = (Base * BigInt(Policy.PenaltyBps)) / 10_000n
  const Refund = ClearedPaidMinor - Penalty - NonRefundableMinor
  return { Penalty, Refund: Refund > 0n ? Refund : 0n }
}

export async function ConfirmCancellation(TenantId: string, ContractId: string, ActorId: string) {
  return db.transaction(async (Tx) => {
    const [Contract] = await Tx.update(Contracts).set({ Status: "Cancelled", CancelledAt: sql`now()` })
      .where(and(eq(Contracts.TenantId, TenantId), eq(Contracts.Id, ContractId), inArray(Contracts.Status, ["Signed", "Amended"])))
      .returning()
    if (!Contract) {
      const Exists = await ContractExists(Tx, TenantId, ContractId)
      throw Exists ? new AppError("CONTRACT_NOT_CANCELLABLE", 409) : new AppError("CONTRACT_NOT_FOUND", 404)
    }
    const Version = await GetVersion(Tx, TenantId, Contract.CurrentVersionId)
    const Paid = await SumClearedPriceAllocations(Tx, TenantId, ContractId)
    const Result = ComputeRefund(Version.CancellationPolicy, Version.PriceMinor, Paid, await SumNonRefundable(Tx, TenantId, ContractId))
    await Tx.insert(CancellationSettlements).values({ TenantId, ContractId, PenaltyMinor: Result.Penalty, RefundMinor: Result.Refund, CreatedBy: ActorId })
    if (Result.Refund > 0n) await Tx.insert(Refunds).values({ TenantId, ContractId, AmountMinor: Result.Refund, CreatedBy: ActorId })
    await Tx.update(Units).set({ Status: "Available", IsResale: true })
      .where(and(eq(Units.TenantId, TenantId), eq(Units.Id, Contract.UnitId), eq(Units.Status, "Contracted")))
    await Tx.update(Installments).set({ Status: "Cancelled" })
      .where(and(eq(Installments.TenantId, TenantId), eq(Installments.ContractId, ContractId), inArray(Installments.Status, ["Scheduled", "Due", "Overdue"])))
    await Tx.insert(Outbox).values({ TenantId, AggregateId: ContractId, Topic: "ContractCancelled", Payload: { ContractId } })
    return Result
  })
}
```

## Verify

- [ ] `[M]` Updating any column of a signed version fails at the database, not only in the UI.
- [ ] `[M]` A second live contract on the same unit is rejected by the partial unique index.
- [ ] `[S]` Refund computed with the snapshotted policy after the tenant changes its current policy.
- [ ] `[S]` Cancellation releases the unit, closes open installments and emits one clawback event.
- [ ] `[A]` A duplicate e-sign callback creates no second signature row.

## Pitfalls

- **One mutable `Contracts` row** → no proof of what was signed → immutable versions with a hash.
- **Refund on everything received** → bounced cheques refunded in cash → cleared payments only.
- **Cancellation in several requests** → unit released but refund never written → one transaction plus outbox.
- **Policy read from settings at cancellation** → old buyers get new terms → snapshot on the version.

## Related

`domains/real-estate/payment-plans.md` · `domains/real-estate/units-inventory.md` · `domains/real-estate/broker-commissions.md` · `domains/commerce/order-state-machine.md` · `backend/data/audit-log.md` · `domains/billing/refunds.md`
