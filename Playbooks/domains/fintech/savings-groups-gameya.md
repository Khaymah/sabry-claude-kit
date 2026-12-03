# Savings circles (gameya)

- **Situation:** a digital "جمعية" (ROSCA): N members each pay a fixed amount every month and one member takes the whole pot each month by position, choosing or drawing positions, early positions paying a fee and late ones getting a bonus, a member who stops paying after taking the pot, swapping positions, a circle that never fills, "قبضت الجمعية ومش بيدفع".
- **Skip when:** a plain shared savings goal with no rotation (a wallet with a target); informal circles the app only reminds people about without touching money (no ledger needed).
- **Decision:** a circle is a fixed schedule generated once at activation (one contribution row per member per cycle and one payout per cycle, pot = members × contribution exactly), money collected into the circle's own escrow ledger account and paid out to the position's member only when that cycle is fully funded or the platform's guarantee fund covers the gap (recording the defaulter's debt as a receivable), with each member's exposure after receiving the pot drawn against a credit limit per identity before they may take an early position. Whether operating circles that hold money needs a CBE or FRA licence, how a guarantee is classified, KYC level and fee rules are dated rows confirmed with the compliance officer and lawyer; whether position-based fees and bonuses are acceptable (they can look like interest) is a **product decision** for the owner and their Sharia adviser. Names and codes the project uses win, while escrow balance, balanced journals, idempotent collection and payout, and identity-level exposure stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small closed circles, manual collection, payout only when everyone paid |
| Standard | Auto-collection from wallet or saved card, position fees and bonuses, guarantee fund, exposure limits |
| Advanced | Open marketplace of circles, position swaps, credit-bureau checks, defaults handed to collections |

## Rules

### Minimum — always, never cut

- `Circles (Id, TenantId, Size, ContributionMinor, Currency, StartDate, Status, Version)`, statuses `Forming → Active → Completed`, or `Forming → Cancelled`. `Size` 2–36, contribution a positive integer within the product's min and max; otherwise `400 VALIDATION_FAILED`.
- `CircleMembers (Id, CircleId, Position, CustomerId, IdentityKey, FeeMinor, BonusMinor, Status)` unique `(TenantId, CircleId, Position)` and `(CircleId, IdentityKey)`: one position per person per circle unless the product allows shares. Fee and bonus are stored per position at join, in piasters, from the dated product table; never recomputed.
- Activation, when the last position fills, generates `CircleContributions (CircleId, MemberId, CycleNo, DueDate, AmountMinor, PaidMinor)` unique `(TenantId, CircleId, MemberId, CycleNo)` and `CirclePayouts (CircleId, CycleNo, MemberId, AmountMinor, Status)` unique `(TenantId, CircleId, CycleNo)` in one transaction; due dates anchored to the start day and clamped to month end (`domains/fintech/installments.md`).
- Contributions: Dr `CustomerWallet` Cr `CircleEscrow` (owner = circle), one journal per contribution row and attempt key, through the wallet's conditional debit (`DebitWallet`, `domains/fintech/wallet-double-entry.md`), in a transaction that first locks the circle row `FOR SHARE`, so it serialises with that circle's payout (`FOR UPDATE`) but not with other contributions; the escrow balance per circle is never negative.
- Payout for cycle k = `Size × ContributionMinor − FeeMinor + BonusMinor` of the position-k member; journal Dr `CircleEscrow` pot, Cr the member's wallet payout, Cr `FeeRevenue` fee, Dr `CircleBonusExpense` bonus. Paid once: `UPDATE "CirclePayouts" … WHERE "Status" = 'Scheduled'`.
- Payout goes only to the member's own wallet (the identity that joined); a payout destination can never be changed in the 72 hours (or the owner's cooling) before the member's cycle.

### Standard — adds

- Exposure: a member at position p in a circle of N owes `(N − p) × C` after receiving the pot. Joining at that position draws that amount on the identity's `Gameya` credit line in the join transaction (`domains/fintech/credit-limits.md`); each later contribution restores it. Positions with no exposure (the last) need no limit.
- Auto-collection on the due date with retries per `domains/billing/dunning.md` cadence, each attempt keyed `(ContributionId, Attempt)`.
- Cycle funded: payout runs on its date if `SUM(PaidMinor)` for the cycle equals the pot. If short and the product has a guarantee: Dr `GuaranteeFund` Cr `CircleEscrow` for the gap, and Dr `MemberReceivable` Cr `GuaranteeFund` per defaulting member, so the guarantee is repaid when the defaulter pays; payout proceeds. Without a guarantee the payout waits and members are told.
- A late payment by a defaulter pays their contribution row; the platform's share is routed back from escrow to `GuaranteeFund` by the same allocation.
- Forming circles have a fill deadline; at expiry the circle is `Cancelled`, nothing has been collected (collection starts only at activation), and fees reserved at join are released.
- Defaulters after their payout go to `domains/fintech/collections-delinquency.md` with the receivable as the loan balance.

### Advanced — adds

- Position swap: both members accept in the app; one transaction swaps positions, re-draws both exposures and keeps already-paid contributions; refused if either has received the pot.
- A member who has not yet received may exit if a replacement takes the position; contributions paid are moved to the replacement's account of the circle by journal and refunded to the leaver.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10 members, 1,000.00 a month | Pot 10,000.00 each cycle; position 1's exposure after payout 9,000.00, position 10's zero |
| Position 1 fee 300.00, position 10 bonus 150.00 (example product rows) | Position 1 receives 9,700.00; position 10 receives 10,150.00; fee and bonus are separate journal lines |
| Last two people take position 5 at the same moment | Unique `(TenantId, CircleId, Position)`: one joins; the other gets `409 POSITION_TAKEN` and the exposure draw rolls back |
| Member at position 2 received the pot and stops paying in month 4 | Guarantee covers the gap (when the product has one); `MemberReceivable` for the member; collections case; payout for month 4 proceeds |
| Circle reaches its fill deadline with 7 of 10 members | `Cancelled`; no money collected; reserved credit-line exposure released |
| Contribution debited twice by a retried auto-collect | Attempt key and the contribution row's `PaidMinor` check: second debit refused, one journal |
| Attacker joins five circles from three accounts, takes position 1 in each and disappears | One credit line per identity across accounts: exposure of all early positions summed, the second or third join is `409 CREDIT_LIMIT_EXCEEDED` |
| Attacker takes over an account a day before its payout and tries to redirect it | Payout only to the member's own wallet; destination changes in the cooling window are refused; cash-out from that wallet is subject to new-device rules (`security/account-takeover-signals.md`) |
| Payout job and a member's late payment for the same cycle run at once | Payout locks the circle row first; the payment waits, then lands in escrow and, if the guarantee was used, repays it |
| Member reads another circle's member list or a circle of another tenant | `404 CIRCLE_NOT_FOUND`; members see positions and first names only, never others' phone numbers or payment status |
| Data at 100×: 200,000 active circles, 2M contributions due on the 1st | Collection job pages due rows by `(DueDate, Id)` with a partial index `WHERE "PaidMinor" < "AmountMinor"`; one wallet debit per row in its own short transaction; payouts processed per circle in id order |
| Twice / parallel: payout job runs twice for one cycle | Guarded `Scheduled → Paid` update and the journal's unique key: one payout |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PayCycle(TenantId: string, CircleId: string, CycleNo: number, BusinessDate: string, UseGuarantee: boolean) {
  return db.transaction(async (Tx) => {
    const [Circle] = await Tx.select().from(Circles).where(and(eq(Circles.Id, CircleId), eq(Circles.TenantId, TenantId), eq(Circles.Status, "Active"))).for("update")
    if (!Circle) throw new AppError("CIRCLE_NOT_FOUND", 404)
    const Pot = BigInt(Circle.Size) * Circle.ContributionMinor
    const [Payout] = await Tx.update(CirclePayouts).set({ Status: "Paying" })
      .where(and(eq(CirclePayouts.CircleId, CircleId), eq(CirclePayouts.CycleNo, CycleNo), eq(CirclePayouts.Status, "Scheduled"))).returning()
    if (!Payout) return null
    const Dues = await Tx.select({ MemberId: CircleContributions.MemberId, Short: sql<string>`(${CircleContributions.AmountMinor} - ${CircleContributions.PaidMinor})::text` })
      .from(CircleContributions).where(and(eq(CircleContributions.CircleId, CircleId), eq(CircleContributions.CycleNo, CycleNo)))
    const Gaps = Dues.map((D) => ({ MemberId: D.MemberId, Short: BigInt(D.Short) })).filter((D) => D.Short > 0n)
    if (Gaps.length && !UseGuarantee) throw new AppError("CIRCLE_CYCLE_UNFUNDED", 409)
    const [Member] = await Tx.select().from(CircleMembers).where(and(eq(CircleMembers.Id, Payout.MemberId), eq(CircleMembers.CircleId, CircleId)))
    const Acc = (Kind: string, Owner?: string) => AccountOf(Tx, TenantId, Kind, Circle.Currency, Owner)
    const Escrow = await Acc("CircleEscrow", CircleId)
    const Guarantee = await Acc("GuaranteeFund")
    const Lines = Gaps.flatMap((G) => [{ AccountId: Guarantee, AmountMinor: G.Short }, { AccountId: Escrow, AmountMinor: -G.Short }])
    for (const G of Gaps) Lines.push({ AccountId: await Acc("MemberReceivable", G.MemberId), AmountMinor: G.Short }, { AccountId: Guarantee, AmountMinor: -G.Short })
    const Net = Pot - Member.FeeMinor + Member.BonusMinor
    Lines.push(
      { AccountId: Escrow, AmountMinor: Pot },
      { AccountId: await Acc("CustomerWallet", Member.CustomerId), AmountMinor: -Net },
      { AccountId: await Acc("FeeRevenue"), AmountMinor: -Member.FeeMinor },
      { AccountId: await Acc("CircleBonusExpense"), AmountMinor: Member.BonusMinor },
    )
    await PostJournal(Tx, TenantId, { Kind: "CirclePayout", ReferenceType: "CirclePayout", ReferenceId: Payout.Id, BusinessDate }, Lines.filter((L) => L.AmountMinor !== 0n))
    await CreditWallet(Tx, TenantId, Member.CustomerId, Circle.Currency, Net, "CirclePayout", Payout.Id)
    await Tx.update(CirclePayouts).set({ Status: "Paid", AmountMinor: Net }).where(and(eq(CirclePayouts.Id, Payout.Id), eq(CirclePayouts.CircleId, CircleId)))
    return { PayoutId: Payout.Id, Net }
  })
}
```

Signs follow `domains/fintech/wallet-double-entry.md` (positive is debit): the gap is Dr `GuaranteeFund` Cr `CircleEscrow`, the defaulter's debt Dr `MemberReceivable` Cr `GuaranteeFund`, and the payout Dr `CircleEscrow` for the whole pot, so escrow ends the cycle at zero and the journal sums to zero. `PostJournal` is `domains/fintech/wallet-double-entry.md`; `AccountOf` and `CreditWallet` are defined once in `domains/fintech/wallet-double-entry.md`; the circle row lock (`FOR UPDATE` here, `FOR SHARE` in each contribution) serialises this with contributions to the same circle. Whether the guarantee fund is shown net of member receivables is the accountant's call. Ran on PostgreSQL 16 through `PostJournal`'s deferred balance trigger: a 10 × 1,000.00 cycle with one 1,000.00 gap, fee 300.00, commits and leaves the circle's escrow at zero.

Other stacks: one locked circle, a guarded payout status, a journal whose lines sum to zero.

## Verify

- [ ] `[M]` Every cycle's payout journal sums to zero and the escrow ends each cycle at zero.
- [ ] `[M]` A payout job run twice pays once.
- [ ] `[M]` Two parallel joins for one position admit one member.
- [ ] `[S]` One identity cannot take early positions beyond its credit line across accounts.
- [ ] `[S]` A defaulter's late payment repays the guarantee fund, not the next recipient twice.
- [ ] `[A]` A swap after either member received the pot is refused.

## Pitfalls

- **Payout from the platform's general balance** → circles silently fund each other → one escrow account per circle.
- **Fee as a percentage computed at payout** → amounts drift from what members agreed → flat fee per position stored at join.
- **No exposure check on early positions** → bust-out after the first payout → credit limit per identity.
- **Collecting before the circle fills** → refunds for cancelled circles → collect only after activation.

## Related

`domains/fintech/credit-limits.md` · `domains/fintech/installments.md` · `domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/collections-delinquency.md` · `domains/billing/dunning.md` · `security/account-takeover-signals.md`
