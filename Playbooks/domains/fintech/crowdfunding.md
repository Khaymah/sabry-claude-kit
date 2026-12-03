# Crowdfunding campaigns

- **Situation:** a campaign raises money from many backers toward a goal by a deadline: donation or reward campaigns, or financing-based campaigns where backers invest or lend; all-or-nothing vs keep-what-you-raise, a hard cap, per-investor limits, a cooling-off period to withdraw, refunds when the goal is missed, platform fee on success, "الحملة وصلت للهدف وبعدين ناس سحبت", the owner funding his own campaign to look successful.
- **Skip when:** a single donation button with no goal or refund rule (`domains/payments-egypt/payment-links.md`); a freelancer's milestone escrow (`domains/marketplace/freelance-escrow-milestones.md`).
- **Decision:** every pledge moves real money into the campaign's own escrow ledger account at pledge time (card authorisations expire long before a 30-day deadline), accepted by one conditional update of `RaisedMinor` against the hard cap, status and deadline, and limited per backer identity; at the deadline (Cairo time) a guarded transition decides `Succeeded` or `Failed` from the escrow total after cooling-off withdrawals, then escrow is released once to the owner minus the platform fee, or refunded pledge by pledge. Whether the campaign type needs an FRA licence (financing-based crowdfunding generally does; the lawyer confirms per campaign type), investor caps, cooling-off length, disclosure and the owner's KYC are dated rows confirmed with the compliance officer and lawyer; names and codes the project uses win, while escrow, atomic caps, identity limits and once-only release or refund stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Donation campaigns, keep-what-you-raise, platform fee on payout |
| Standard | All-or-nothing, hard caps, refunds, cooling-off, backer limits, owner KYC |
| Advanced | Financing-based (equity or debt) campaigns under an FRA licence, investor categories, allocation of shares or notes, secondary rules |

## Rules

### Minimum — always, never cut

- `Campaigns (Id, TenantId, OwnerId, OwnerIdentityKey, Kind, Model, GoalMinor, HardCapMinor, RaisedMinor, Currency, OpensAt, ClosesAt, Status, FeeBps)`, statuses `Draft → Live → Succeeded | Failed | Cancelled`, then `Released` or `Refunded`; `CHECK ("RaisedMinor" BETWEEN 0 AND "HardCapMinor")`.
- A pledge is accepted by `UPDATE "Campaigns" SET "RaisedMinor" = "RaisedMinor" + $a WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Live' AND now() < "ClosesAt" AND "RaisedMinor" + $a <= "HardCapMinor" RETURNING`; no row is `409 CAMPAIGN_NOT_ACCEPTING` (closed or full); the response includes the room left when full.
- `Pledges (Id, TenantId, CampaignId, BackerId, IdentityKey, AmountMinor, Status, IdempotencyKey, PaymentRef)` unique `(TenantId, BackerId, IdempotencyKey)`. Money moves at pledge: Dr the backer's wallet or `GatewayClearing` (a captured card payment), Cr `CampaignEscrow` (owner = campaign) (`domains/fintech/wallet-double-entry.md`). A card payment is captured before the pledge counts; an authorisation alone never counts.
- Release on success: one journal Dr `CampaignEscrow` total, Cr owner's wallet net, Cr `FeeRevenue` fee = `HalfUp(Raised × FeeBps, 10,000)` (the stated rule), guarded by `UPDATE … SET "Status" = 'Released' WHERE "Status" = 'Succeeded'`. The owner's payout to a bank then follows `domains/fintech/payouts.md`.
- Refund on failure or cancellation: each pledge `Paid → Refunded` by a guarded update and its own reversing journal, back to the instrument it came from (wallet credit, or a gateway refund through `domains/payments-egypt/gateway-refunds-voids.md`); never to a different account.
- Pledges from the owner's identity, or from accounts sharing it, are refused (`409 PLEDGE_NOT_ALLOWED`) or excluded from the goal, per the owner's rule written once.
- Amounts are positive integers within the campaign's min and max pledge; a pledge after `ClosesAt` by the server clock is refused whatever the client shows.

### Standard — adds

- Backer limits per campaign and per period (per year for investors) are identity-level conditional upserts (`domains/fintech/p2p-transfer-limits.md` pattern, `Direction = 'Invest'`) in the pledge transaction; dated rows from compliance.
- Cooling-off: a backer may withdraw within the dated window (and never after `ClosesAt` for all-or-nothing); withdrawal decrements `RaisedMinor` by a relative update and refunds that pledge only.
- Close job at `ClosesAt` (Cairo wall time, `backend/data/time-zones.md`): waits for withdrawals whose window extends past close, then sets `Succeeded` if `RaisedMinor >= GoalMinor` (all-or-nothing) or always for keep-what-you-raise, else `Failed`, by `UPDATE … WHERE "Status" = 'Live'`.
- Release waits a configurable hold (default 14 days for card-funded pledges) so card chargebacks land before the money leaves; chargebacks during the hold reduce the release.
- Campaign owners pass KYC at the level the campaign size needs (`domains/fintech/kyc-onboarding.md`); a campaign cannot go `Live` without it.
- Escrow invariant per campaign: `CampaignEscrow` balance equals `RaisedMinor` until release; the nightly check alerts on any gap.

### Advanced — adds

- Financing-based campaigns record the instrument each investor receives (shares, notes) at release, allocated from the final pledges, with the remainder rule stated (whole shares only, leftover cash refunded).
- Investor categories (retail, qualified) with different caps; category evidence is a KYC check row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hard cap 500,000.00, raised 499,000.00, pledge of 2,000.00 | `409 CAMPAIGN_NOT_ACCEPTING` with 1,000.00 room; the backer can pledge up to the room |
| Pledge sent at 23:59:59.8 Cairo, reaches the server after `ClosesAt` | Refused; the server clock decides |
| All-or-nothing goal 100,000.00 reached, then a 5,000.00 cooling-off withdrawal before close | `RaisedMinor` 95,000.00; at close the campaign `Failed`; all pledges refunded |
| Campaign fails with 3,000 pledges | Refund job processes pledges in pages; each pledge refunded once to its own instrument; the campaign is `Refunded` when none remain `Paid` |
| Platform fee 5% on 123,456.78 | 6,172.84 (half-up from 6,172.839), owner receives 117,283.94 |
| Owner pledges from a second account to reach the goal | Same identity: refused or excluded per the rule; the campaign does not succeed on its own money |
| Attacker funds a campaign with stolen cards and the owner cashes out fast | Card-funded release waits the hold; chargebacks reduce the release; owner KYC gives a known party to pursue |
| Investor splits 200,000.00 across three accounts to pass a per-investor cap | Cap counted per identity; the second account's pledge is refused with `409 INVESTOR_LIMIT_EXCEEDED` |
| Pledge request replayed, or the release job re-run | Idempotency key replays the pledge; guarded `Succeeded → Released` posts one journal |
| Backer reads another campaign's backer list or a campaign of another tenant | Backer names shown only if each backer opted in; other-tenant ids are `404 CAMPAIGN_NOT_FOUND` |
| Data at 100×: a viral campaign takes 300 pledges a second | The campaign row is a hot spot: each pledge updates it as its last statement, so the lock lasts from that update to commit (a few ms); above that rate pledges are queued and applied in order by one worker per campaign |
| Twice / parallel: two last pledges race for the remaining room | The conditional update admits the one that fits; the other gets `409 CAMPAIGN_NOT_ACCEPTING` and its payment is refunded or never captured |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Pledge(TenantId: string, Backer: TBacker, CampaignId: string, Amount: bigint, Key: string, BusinessDate: string, Limits: TLimitCheck[]) {
  if (Amount <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Existing] = await Tx.select().from(Pledges)
      .where(and(eq(Pledges.TenantId, TenantId), eq(Pledges.BackerId, Backer.Id), eq(Pledges.IdempotencyKey, Key)))
    if (Existing) return Existing
    const [Target] = await Tx.select({ Currency: Campaigns.Currency }).from(Campaigns).where(and(eq(Campaigns.Id, CampaignId), eq(Campaigns.TenantId, TenantId)))
    if (!Target) throw new AppError("CAMPAIGN_NOT_FOUND", 404)
    await ConsumeLimits(Tx, TenantId, Amount, Limits).catch((E) => { throw E instanceof AppError ? new AppError("INVESTOR_LIMIT_EXCEEDED", 409) : E })
    const [Row] = await Tx.insert(Pledges).values({ TenantId, CampaignId, BackerId: Backer.Id, IdentityKey: Backer.IdentityKey, AmountMinor: Amount, Status: "Paid", IdempotencyKey: Key }).returning()
    await DebitWallet(Tx, TenantId, Backer.Id, Target.Currency, Amount, "Pledge", Row.Id)
    await PostJournal(Tx, TenantId, { Kind: "Pledge", ReferenceType: "Pledge", ReferenceId: Row.Id, BusinessDate }, [
      { AccountId: await AccountOf(Tx, TenantId, "CustomerWallet", Target.Currency, Backer.Id), AmountMinor: Amount },
      { AccountId: await AccountOf(Tx, TenantId, "CampaignEscrow", Target.Currency, CampaignId), AmountMinor: -Amount },
    ])
    const [Accepted] = await Tx.update(Campaigns).set({ RaisedMinor: sql`${Campaigns.RaisedMinor} + ${Amount}` })
      .where(and(eq(Campaigns.Id, CampaignId), eq(Campaigns.TenantId, TenantId), eq(Campaigns.Status, "Live"),
        ne(Campaigns.OwnerIdentityKey, Backer.IdentityKey), lt(sql`now()`, Campaigns.ClosesAt),
        sql`${Campaigns.RaisedMinor} + ${Amount} <= ${Campaigns.HardCapMinor}`))
      .returning({ Id: Campaigns.Id })
    if (!Accepted) throw new AppError("CAMPAIGN_NOT_ACCEPTING", 409)
    return Row
  })
}

export const PlatformFee = (Raised: bigint, FeeBps: bigint) => (2n * Raised * FeeBps + 10_000n) / 20_000n
```

The campaign row is updated last, so its lock is held only from that statement to commit; a refusal there rolls back the pledge, debit, journal and limit use together. The backer's identity limits (`ConsumeLimits` of `domains/fintech/p2p-transfer-limits.md`, `Direction: "Invest"`) run in the same transaction. `DebitWallet` and `AccountOf` are defined once in `domains/fintech/wallet-double-entry.md`. The update excludes the owner's identity (the "refuse" variant of the rule), so the same message covers full, closed and owner pledges; the route reads the campaign afterwards to report the room left. `PlatformFee(12_345_678n, 500n)` returns `617_284n`, checked by running it.

Other stacks: the same conditional update on the campaign row, escrow postings per pledge, guarded close, release and refund.

## Verify

- [ ] `[M]` 100 parallel pledges on a campaign 10 pledges from its hard cap: `RaisedMinor` never passes the cap.
- [ ] `[M]` Release run twice posts one journal; refund run twice refunds each pledge once.
- [ ] `[M]` A pledge after `ClosesAt` is refused even with a client clock behind.
- [ ] `[S]` A cooling-off withdrawal that drops an all-or-nothing campaign below its goal makes it fail at close.
- [ ] `[S]` `CampaignEscrow` balance equals `RaisedMinor` for every live campaign.
- [ ] `[A]` Share allocation leaves no fractional share; leftover cash is refunded.

## Pitfalls

- **Holding card authorisations until the deadline** → they expire after days and the money is gone → capture into escrow, refund on failure.
- **Counting pledges, then checking the cap in code** → overfunding past the hard cap → conditional update.
- **Releasing the moment the goal is hit** → withdrawals and chargebacks after the money left → release after close, cooling-off and hold.
- **Refunding to "the backer's wallet" for card pledges** → money laundering path → refund to the original instrument.

## Related

`domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/p2p-transfer-limits.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/payouts.md` · `domains/fintech/chargebacks.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/marketplace/freelance-escrow-milestones.md`
