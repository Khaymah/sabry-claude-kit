# Driver cash and earnings netting

- **Situation:** gig drivers or riders (food delivery, ride-hailing, freelance couriers) keep the cash they collect and also earn per trip, "the driver owes us 1,200 and we owe him 800", weekly netting, cash limit that blocks cash orders, driver deposits what he owes by Fawry, InstaPay or at a hub, rider pays the restaurant in cash then collects from the customer, "رصيد المندوب بالسالب", "المندوب مش بيستلم اوردرات كاش".
- **Skip when:** salaried drivers hand all cash to a hub cashier daily: that is `domains/logistics/cod-settlement.md` alone. Paying out earnings (bank details, failed transfers) is `domains/fintech/payouts.md`.
- **Decision:** a gig driver has two ledgers that never mix silently: the cash ledger of `domains/logistics/cod-settlement.md` (`DriverCashEntries`, cash he holds that belongs to us, merchants or restaurants) and his earnings wallet (`Wallets` + `LedgerEntries` of `domains/fintech/payouts.md`); they meet only through a daily netting that writes an equal and opposite pair of entries in one transaction, and the cash limit is enforced by a conditional update at offer time. Limits, schedules and codes are defaults when the project has none; integer minor units, one transaction per pair, the tenant filter and provider-confirmed deposits stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Drivers collect cash; owed cash and earnings shown side by side; manual settlement |
| Standard | Cash limit per driver, daily netting, deposits by Fawry or InstaPay, driver statement |
| Advanced | Riders paying restaurants at pickup, limit tiers by tenure, float declared by the rider, fraud signals |

## Rules

### Minimum — always, never cut

- Each driver has one `CashModel`: `Handover` (cod-settlement's cashier flow) or `Netting` (this file). A handover driver is never netted; switching models needs cash in hand at zero.
- Amounts are `bigint` piasters (`backend/data/money.md`); cash in hand is the cached `Drivers.CashInHandMinor` (positive: he owes us), earnings are the cached `Wallets.Balance` (positive: we owe him); each changes only by a relative update in the same transaction as its entry.
- Entry kinds on the cash side, each unique per `(TenantId, DeliveryId, Kind)` or `(TenantId, ReferenceId, Kind)`: `Collected` (+, cash from the customer or rider), `PaidToMerchant` (−, cash the rider paid a restaurant), `Deposited` (−, a confirmed Fawry, InstaPay or hub payment), `OffsetFromEarnings` (−, netting), plus cod-settlement's `HandedOver`, `Shortage`, `Overage`.
- Cash tips never enter either ledger; card tips are earnings.
- Drivers see only their own ledgers (driver id from the session); another driver's statement id → `404`. Ops staff see drivers in their scope (`backend/auth/scoped-access.md`).

### Standard — adds

- Cash limit: offering a cash job is `UPDATE "Drivers" SET "ExpectedCashMinor" = "ExpectedCashMinor" + $Due WHERE … AND "CashInHandMinor" + "ExpectedCashMinor" + $Due <= "CashLimitMinor"`; no row → the job is not offered to him and an explicit assign answers `409 DRIVER_CASH_LIMIT` (the code of `domains/logistics/delivery-assignment.md`). Card-paid jobs still reach him.
- `ExpectedCashMinor` drops by the same `$Due` when the job ends (delivered, failed, cancelled, reassigned), in that transaction; the delivered path adds the `Collected` entry at the same time.
- Over `HardLimitMinor` (default 2 × the limit) he cannot start a shift: `409 DRIVER_CASH_LIMIT` at shift start (`domains/logistics/fleet-drivers.md`) until he deposits.
- Daily netting (Cairo early morning, `backend/reliability/background-jobs.md`): per driver, `Offset = min(CashInHand, Payable)` where `Payable` is the wallet balance outside the payout holding window; write `OffsetFromEarnings −Offset` on the cash side and `CashOffset −Offset` on the earnings side, both referencing one `DriverNettings(DriverId, Day)` row unique per driver and day.
- After netting, a positive cash in hand is what he must deposit; a positive payable goes to the next payout run. A payout never runs for a driver before that day's netting.
- Deposits: a Fawry reference for the owed amount (`domains/payments-egypt/fawry-reference-pay.md`) or an InstaPay transfer (`domains/payments-egypt/wallets-instapay.md`); the `Deposited` entry is written only from the verified notification or a matched statement line, for the amount actually paid, deduped by `ProcessedWebhooks (Provider, ConnectionId, EventId)`.
- Ride-hailing cash trip: `Collected` for the full fare on the cash side and `TripEarning` for his share on the earnings side; netting leaves exactly our commission owed, and each side reconciles to the rider's receipt.
- The driver statement shows both ledgers per Cairo day with the net position, from entries, never recomputed totals.

### Advanced — adds

- Food with cash-paid restaurants: `PaidToMerchant` at pickup for the restaurant's amount, `Collected` at delivery for the customer's; a cancellation after pickup leaves him negative (we owe him) and is reimbursed as an earnings credit under the cancellation policy, never by editing the entry.
- The rider declares the cash he carries (`DeclaredFloatMinor`); orders whose restaurant amount exceeds it are not offered to him.
- Limit tiers by tenure and deposit record (new: low limit); a missed deposit deadline drops the tier.
- Daily check: entry sums equal both cached balances for every driver; total cash owed across drivers equals the receivable in the books (`domains/fintech/wallet-double-entry.md`); a mismatch alerts, never auto-fixes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cash in hand 2,700.00, expected 200.00, limit 3,000.00, new cash order 250.00 | Conditional update fails; order not offered; card orders still offered; the app shows "deposit to receive cash orders" |
| Owes 1,200.00, payable earnings 800.00 | Netting writes −80000 on both sides; he owes 400.00; payout 0 |
| Owes 1,200.00, payable 1,500.00 | Offset 1,200.00; cash in hand 0; 300.00 goes to the next payout |
| Earnings credited an hour ago, still inside the holding window | Not offset today; netted on a later day once outside the window |
| Fawry reference for 1,500.00 paid 1,000.00 | `Deposited −100000`; 500.00 still owed; the limit check sees the new balance at once |
| The same Fawry notification delivered three times | One `ProcessedWebhooks` row, one `Deposited` entry; retries answer 200 |
| Rider paid the restaurant 300.00, customer cancels after pickup | `PaidToMerchant −30000` stays; cash in hand −300.00; reimbursement is an earnings credit if the policy says so; the food is recorded as waste |
| Driver asks for the statement of another driver's id | Lookup filters `DriverId = caller` and tenant → `404` |
| Driver amount typed as `"١٢٠٠"` on a manual hub deposit | Normalised by `ToMinor` at the edge; cashier-confirmed entry; a mismatch with the counted cash follows cod-settlement's shortage rule |
| Data at 100×: 50k drivers, 1M cash jobs a day | Offer check is one primary-key conditional update; nightly netting pages drivers 500 at a time on index `(TenantId, CashModel) WHERE "CashInHandMinor" > 0`, one short transaction per driver |
| Twice / parallel: the netting job runs twice for the same day, or overlaps a payout | Unique `(TenantId, DriverId, Day)` on `DriverNettings` makes the second a no-op; netting locks the driver row then the wallet, the payout locks the wallet, so they serialise on the wallet and the payout reads the balance after the offset |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function NetDriverDay(TenantId: string, DriverId: string, Day: string, HoldCutoff: Date) {
  return db.transaction(async (Tx) => {
    const [D] = await Tx.select({ Cash: Drivers.CashInHandMinor, WalletId: Drivers.EarningsWalletId }).from(Drivers)
      .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId), eq(Drivers.CashModel, "Netting"))).for("update")
    if (!D?.WalletId) return null
    const [Run] = await Tx.insert(DriverNettings).values({ TenantId, DriverId, Day }).onConflictDoNothing().returning({ Id: DriverNettings.Id })
    if (!Run) return null
    const [W] = await Tx.select({ Balance: Wallets.Balance }).from(Wallets).where(and(eq(Wallets.Id, D.WalletId), eq(Wallets.TenantId, TenantId))).for("update")
    const [Held] = await Tx.select({ Sum: sql<string>`coalesce(sum(${LedgerEntries.Amount}), 0)` }).from(LedgerEntries)
      .where(and(eq(LedgerEntries.TenantId, TenantId), eq(LedgerEntries.WalletId, D.WalletId), gt(LedgerEntries.Amount, 0n), gt(LedgerEntries.CreatedAt, HoldCutoff)))
    const Payable = W.Balance - BigInt(Held.Sum)
    const Offset = D.Cash <= 0n || Payable <= 0n ? 0n : D.Cash < Payable ? D.Cash : Payable
    if (Offset > 0n) {
      await Tx.insert(DriverCashEntries).values({ TenantId, DriverId, Kind: "OffsetFromEarnings", AmountMinor: -Offset, ReferenceId: Run.Id })
      await Tx.update(Drivers).set({ CashInHandMinor: sql`${Drivers.CashInHandMinor} - ${Offset}` })
        .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId)))
      await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} - ${Offset}` }).where(and(eq(Wallets.Id, D.WalletId), eq(Wallets.TenantId, TenantId)))
      await Tx.insert(LedgerEntries).values({ TenantId, WalletId: D.WalletId, Amount: -Offset, ReferenceType: "CashOffset", ReferenceId: Run.Id, BalanceAfter: W.Balance - Offset })
    }
    await Tx.update(DriverNettings).set({ OffsetMinor: Offset }).where(and(eq(DriverNettings.Id, Run.Id), eq(DriverNettings.TenantId, TenantId)))
    return { OffsetMinor: Offset, StillOwedMinor: D.Cash - Offset }
  })
}
```

Driver row first, then wallet; the payout run of `domains/fintech/payouts.md` locks only the wallet, so there is no lock cycle and the two serialise on the wallet row. The payout job skips a netting driver who has no `DriverNettings` row for today. `HoldCutoff` is `Now − HoldingDays` from `domains/fintech/payouts.md`; the held sum reads the index `LedgerEntries (WalletId, CreatedAt)` over the window only. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables.

Other stacks: the same two locked rows and one pair of entries per day in any ORM.

## Verify

- [ ] `[M]` No code path changes `CashInHandMinor` or `Wallets.Balance` without inserting its entry in the same transaction.
- [ ] `[S]` Owed 1,200.00 and payable 800.00 net to owed 400.00 and payable 0; running the job again changes nothing.
- [ ] `[S]` A driver at his limit receives card jobs but no cash job, under a concurrent offer test.
- [ ] `[S]` A replayed Fawry notification creates one `Deposited` entry.
- [ ] `[A]` The daily check finds zero drivers whose entry sums differ from their cached balances.

## Pitfalls

- **One balance column mixing cash owed and earnings** → no way to explain a driver's number or the books → two ledgers and explicit offsets.
- **Limit checked by reading the balance in JS before offering** → parallel offers push drivers far over the limit → conditional update.
- **Paying out before netting** → we transfer money to drivers who owe us more → netting first, same lock order.
- **Crediting a deposit when the driver uploads a screenshot** → fake receipts → provider-confirmed notification or matched statement only.

## Related

`domains/logistics/cod-settlement.md` · `domains/fintech/payouts.md` · `domains/logistics/delivery-assignment.md` · `domains/logistics/fleet-drivers.md` · `domains/payments-egypt/fawry-reference-pay.md` · `domains/payments-egypt/wallets-instapay.md` · `domains/fintech/wallet-double-entry.md` · `domains/logistics/food-delivery-dispatch.md` · `domains/logistics/ride-hailing-dispatch.md`
