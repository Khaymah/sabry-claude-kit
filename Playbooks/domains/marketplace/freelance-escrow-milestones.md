# Freelance escrow and milestones

- **Situation:** a freelance or services marketplace where the client pays a milestone up front, the money is held until the work is delivered and approved, the freelancer is paid after approval or automatically when the client stays silent, revisions, partial release, "العميل استلم الشغل ومش عايز يدفع", "the freelancer disappeared after funding", stolen cards used to fund and approve at once.
- **Skip when:** the platform never touches the money (introductions only, the client pays the freelancer directly); or the work is sold as a fixed-price product with delivery (`domains/marketplace/multi-vendor-orders.md`).
- **Decision:** held money is a balance, never a flag: each milestone has its own escrow ledger (`EscrowEntries`: `Fund` +, `Release` −, `Refund` −) and a cached `EscrowMinor` changed in the same transaction, and a settlement is one guarded status update that empties the escrow into exactly two parts (released to the freelancer's vendor ledger as `Pending` earnings with the stored commission share, refunded to the client) that sum to what was held. Holding days, auto-release days, revision limits and codes are defaults when the project has none; the ledger, the guarded transition, integer minor units and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed-price milestones, client approves, staff settle disagreements |
| Standard | Auto-release on silence, revisions, partial settlement, disputes, linked-party and leakage checks |
| Advanced | Hourly contracts with weekly billing, risk-based holding, change orders, double-entry escrow accounts |

## Rules

### Minimum — always, never cut

- `Milestones(Id, TenantId, ContractId, ClientId, VendorId, Status, Currency, AmountMinor, EscrowMinor, ReleasedMinor, CommissionMinor, PaymentId, AutoReleaseAt)` with `CHECK ("EscrowMinor" BETWEEN 0 AND "AmountMinor")`; statuses `Draft → Funded → Submitted → Settled`, plus `RevisionRequested`, `Disputed`, `Cancelled`.
- Funding happens only from a verified payment webhook (`security/incoming-webhook-verification.md`, `ProcessedWebhooks`) whose amount and currency equal `AmountMinor`; it writes the `Fund` entry (unique `(TenantId, MilestoneId, Kind)`), raises `EscrowMinor` and moves `Draft → Funded` with a guarded update, in one transaction. A mismatch funds nothing and goes to review.
- The amount of a funded milestone is never edited; more work is a new milestone, less work is a partial refund at settlement.
- Commission is resolved at funding from the rules of `domains/marketplace/commissions.md` and stored on the milestone (`CommissionMinor`); settlement takes the share `CommissionMinor × Released ÷ AmountMinor` (floor), so a change of rates later never touches it.
- Settlement: guarded update `WHERE "Status" IN (<allowed>) AND "EscrowMinor" = "AmountMinor"`, then `Release` and `Refund` entries, the freelancer's `Sale` and `Commission` entries in `VendorLedgerEntries` (`domains/marketplace/vendor-payouts.md`, `ReferenceType = 'Milestone'`), and the client refund through `CreateRefund` (`domains/billing/refunds.md`); the provider call runs after commit.
- Roles come from the session: only the contract's client approves or requests revisions, only its freelancer submits; any other user, or another tenant, gets `404 MILESTONE_NOT_FOUND` for the id.
- Amounts parsed with `ToMinor` at the edge: positive, at most the configured cap (default 10^10 minor units) → otherwise `400 VALIDATION_FAILED`.

### Standard — adds

- Submit sets `AutoReleaseAt` = now + auto-release days (default 14 Cairo days); reminders to the client at day 7 and 12; the auto-release job settles `WHERE "Status" = 'Submitted' AND "AutoReleaseAt" <= now()` with actor `system`.
- Revision request clears `AutoReleaseAt` and moves to `RevisionRequested`; after the limit (default 3) the next request must be a dispute.
- A dispute (`domains/marketplace/disputes.md`) moves the milestone to `Disputed` and stops auto-release; the money is already in escrow, so no payout hold is needed. Resolution is a split settlement from `Disputed`.
- Released earnings are `Pending` until `ReleaseOn` (Cairo date + holding days, default 14), so a chargeback on the funding payment lands while the money is still on the platform.
- Collusion: a contract between a client and a freelancer who are linked (`IsLinkedParty` of `security/promo-coupon-abuse.md`: shared verified phone, card fingerprint, device or payout bank account) is refused `403 PARTIES_LINKED`; a milestone approved within 1 hour of being funded by a card on the client's first contract gets 30 holding days instead of 14 and enters the fraud review queue (`domains/fintech/fraud-velocity-rules.md`).
- Off-platform leakage: before the first milestone is funded, phone numbers, emails, links and "واتساب" spelled with digits or spaces are masked in contract messages (`domains/messaging/in-app-chat.md`); repeated contact attempts are flagged, never silently ignored.
- Contract cancel: funded milestones not yet submitted are refunded in full; submitted ones need approval, a split, or a dispute.
- Nightly invariant: `SUM("EscrowMinor")` equals the sum of `EscrowEntries` per tenant and currency, and equals the escrow liability in the books.

### Advanced — adds

- With `domains/fintech/wallet-double-entry.md`, each milestone owns a ledger account of kind `Escrow` (a kind that file's `Kind` list must gain): funding Dr `GatewayClearing` Cr `Escrow`; release Dr `Escrow` Cr `MerchantWallet` and `FeeRevenue`; refund Dr `Escrow` Cr `GatewayClearing`.
- Hourly contracts: weekly time logs are billed to the client's saved card on Monday, held in escrow for a 5-day review window, then released like a milestone.
- Risk-based holding per freelancer (new, high dispute rate, linked-account history) stored on the vendor and snapshotted on each release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Funding webhook delivered twice | `ProcessedWebhooks` and unique `(TenantId, MilestoneId, 'Fund')`: one entry, `EscrowMinor` raised once |
| Provider reports 4,900.00 paid for a 5,000.00 milestone | Not funded; payment flagged for review and refunded or completed; the milestone stays `Draft` |
| Client approves while the auto-release job settles the same milestone | One guarded update wins; the other affects 0 rows (`409 MILESTONE_STATE_CHANGED` to the client; the job skips it); one `Release` entry, one `Sale` entry |
| Dispute resolved 60/40 on 10,000.00, stored commission 1,000.00 | Released 6,000.00 with commission 600.00; refunded 4,000.00; escrow 0; entries sum to the 10,000.00 funded |
| Dispute opened one hour before `AutoReleaseAt` | Status `Disputed`; the job's `WHERE "Status" = 'Submitted'` skips it; nothing released |
| Card funding on the client's first contract, approval 10 minutes later, chargeback on day 9 | Earnings still `Pending` (30 holding days on that path); chargeback debits the pending `Sale`; the freelancer is never paid out for it |
| Client and freelancer accounts share a verified phone or payout bank account | `403 PARTIES_LINKED` at contract creation; nothing is funded |
| Freelancer calls approve on his own milestone, or a user of another tenant reads it | `404 MILESTONE_NOT_FOUND` |
| Amount "0", "-5" or "99999999999" in a new milestone | `400 VALIDATION_FAILED` |
| Data at 100×: 2M funded milestones, 20k auto-releases a day | Job reads partial index `(AutoReleaseAt) WHERE "Status" = 'Submitted'` in pages of 500, one short transaction per milestone; client and freelancer lists keyset on `(TenantId, ClientId, Status, Id)` and `(TenantId, VendorId, Status, Id)` |
| Twice / parallel: client double-clicks approve | Second guarded update finds `Settled` → `409 MILESTONE_STATE_CHANGED`; the ledger unique key would reject a second `Release` anyway |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SettleMilestone(Tx: TTx, TenantId: string, MilestoneId: string, ReleaseMinor: bigint, Reason: "Approved" | "AutoRelease" | "DisputeResolved", ReleaseOn: string) {
  if (ReleaseMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ReleaseMinor", Code: "too_small" }])
  const From = Reason === "DisputeResolved" ? ["Disputed"] : ["Submitted"]
  const [M] = await Tx.update(Milestones)
    .set({ Status: "Settled", EscrowMinor: 0n, ReleasedMinor: ReleaseMinor, SettledAt: sql`now()` })
    .where(and(
      eq(Milestones.TenantId, TenantId), eq(Milestones.Id, MilestoneId), inArray(Milestones.Status, From),
      sql`${Milestones.EscrowMinor} = ${Milestones.AmountMinor}`, gte(Milestones.AmountMinor, ReleaseMinor),
      Reason === "AutoRelease" ? sql`${Milestones.AutoReleaseAt} <= now()` : undefined,
    ))
    .returning()
  if (!M) throw new AppError("MILESTONE_STATE_CHANGED", 409)
  const RefundMinor = M.AmountMinor - ReleaseMinor
  const CommissionShare = (M.CommissionMinor * ReleaseMinor) / M.AmountMinor
  const Escrow = [{ Kind: "Release", AmountMinor: -ReleaseMinor }, { Kind: "Refund", AmountMinor: -RefundMinor }].filter((E) => E.AmountMinor !== 0n)
  await Tx.insert(EscrowEntries).values(Escrow.map((E) => ({ TenantId, MilestoneId, ...E })))
  if (ReleaseMinor > 0n) {
    const Base = { TenantId, VendorId: M.VendorId, ReferenceType: "Milestone", ReferenceId: M.Id, Bucket: "Pending", ReleaseOn }
    await Tx.insert(VendorLedgerEntries).values([
      { ...Base, Kind: "Sale", AmountMinor: ReleaseMinor },
      { ...Base, Kind: "Commission", AmountMinor: -CommissionShare },
    ])
    await Tx.update(VendorBalances).set({ PendingMinor: sql`${VendorBalances.PendingMinor} + ${ReleaseMinor - CommissionShare}` })
      .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, M.VendorId)))
  }
  if (RefundMinor > 0n) await CreateRefund(Tx, TenantId, M.PaymentId!, RefundMinor, { Type: "Milestone", Id: M.Id })
  await Tx.insert(Outbox).values({ TenantId, AggregateId: M.Id, Topic: "MilestoneSettled", Payload: { MilestoneId: M.Id, Reason, ReleaseMinor: String(ReleaseMinor) } })
  return M
}
```

The caller computes `ReleaseOn` from the Cairo date and the holding days for this path (risk rules included) and passes `ReleaseMinor = AmountMinor` for an approval or auto-release. The guarded update runs first, so everything after it runs once; `EscrowEntries` is unique on `(TenantId, MilestoneId, Kind)` and `VendorLedgerEntries` on `(TenantId, ReferenceType, ReferenceId, Kind)` as the second guard.

Other stacks: the same ledger rows and one guarded transition; any language with integer arithmetic.

## Verify

- [ ] `[M]` After any sequence of fund, settle and refund in the test suite, `EscrowMinor` equals the sum of the milestone's `EscrowEntries` and is never negative.
- [ ] `[M]` A replayed funding webhook funds once; a mismatched amount funds nothing.
- [ ] `[M]` The freelancer cannot approve his own milestone (404).
- [ ] `[S]` Approve and auto-release fired in parallel produce one settlement.
- [ ] `[S]` A 60/40 split releases and refunds amounts that sum exactly to the funded amount, with the commission share floored.
- [ ] `[A]` Escrow account balances in the double-entry books equal the sum of `EscrowMinor`.

## Pitfalls

- **`IsFunded` boolean on the milestone** → no trace of partial refunds or top-ups, books never tie → an escrow ledger with a cached balance.
- **Releasing straight to `Available`** → stolen-card fund-and-approve is withdrawn before the chargeback → `Pending` with holding days.
- **Commission recomputed at release from current rules** → statements change after a rate change → stored at funding.

## Related

`domains/marketplace/vendor-payouts.md` · `domains/marketplace/commissions.md` · `domains/marketplace/disputes.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/billing/refunds.md` · `domains/messaging/in-app-chat.md` · `security/incoming-webhook-verification.md` · `security/promo-coupon-abuse.md` · `backend/data/money.md`
