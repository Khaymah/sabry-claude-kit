# Transaction fee pricing

- **Situation:** fees on transfers, cash-out, bill payment, card top-up or merchant payments: fixed plus percentage, minimum and maximum, tiers by amount, different fees per channel or KYC level, "اول ٣ تحويلات في الشهر مجانا", VAT on the fee, who pays the fee, "الرسوم اتحسبت غلط", changing the price list without touching old transactions.
- **Skip when:** subscription pricing (`domains/billing/subscriptions.md`); a marketplace commission per order line (`domains/marketplace/commissions.md`); interest on a loan (`domains/fintech/interest-schedules.md`).
- **Decision:** a fee is computed by one pure function from a dated, versioned `FeeSchedules` row (fixed + basis points, clamped to min and max, tier chosen by the stated rule) in integer piasters with half-up rounding, shown to the customer as a stored `FeeQuotes` row, and applied exactly as quoted inside the money-moving transaction as its own ledger line credited to `FeeRevenue`. Fee values, VAT treatment and any regulator cap are dated rows confirmed with the owner, their accountant and compliance officer; codes and names the project uses win, while integer arithmetic, server-side computation, quote-once use and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two flat fees, set by the owner, one channel |
| Standard | Fixed + %, min/max, tiers, per channel and KYC level, quotes, VAT on fees, free-count promotions |
| Advanced | Monthly volume tiers, merchant-specific pricing, fee sharing with agents or partners, regulator fee caps per channel |

## Rules

### Minimum — always, never cut

- The fee is computed on the server from the schedule; a fee or total sent by the client is ignored. The customer confirms a quote id, never a number.
- `FeeSchedules (Id, TenantId, TxnType, Channel, KycLevel, Version, EffectiveFrom, EffectiveTo)` and `FeeTiers (ScheduleId, FromMinor, ToMinor, FixedMinor, Bps, MinMinor, MaxMinor, Payer)`. Tiers are half-open `[FromMinor, ToMinor)`, `ToMinor` null for the top tier; schedules for the same key never overlap in time (exclusion constraint, `CREATE EXTENSION btree_gist`).
- `ComputeFee`: `HalfUp(Amount × Bps, 10,000) + FixedMinor`, then clamped to `[MinMinor, MaxMinor]`, all `bigint`. The clamp runs after rounding, so the minimum is never undercut by a rounded-down percentage.
- Tier rule is named: `WholeAmount` (the whole amount at the tier it falls in, default) or `Sliced` (each slice at its own rate). Never mixed in one schedule.
- Fee is its own ledger line: Dr the payer's wallet, Cr `FeeRevenue` (`domains/fintech/wallet-double-entry.md`), in the same journal as the movement; never netted silently into the transferred amount.
- `Payer` is `Sender` (debit = amount + fee), `Receiver` (credited = amount − fee) or `Merchant`. A receiver-paid fee that is `>=` the amount is `400 VALIDATION_FAILED` on `Amount`.
- Whether a fee on a credit product is a fee or disguised interest (percentage of the financed amount) is a **product decision** for the owner and their legal or Sharia adviser, recorded on the product.

### Standard — adds

- Quote: `FeeQuotes (Id, TenantId, CustomerId, TxnType, AmountMinor, FeeMinor, VatMinor, ScheduleId, ExpiresAt, UsedAt)`; default life 10 minutes. The money call takes `QuoteId` plus the idempotency key and consumes it with one conditional `UPDATE … SET "UsedAt" = now() WHERE "Id" = $1 AND "TenantId" = $2 AND "CustomerId" = $3 AND "UsedAt" IS NULL AND "ExpiresAt" > now() RETURNING`; no row is `409 FEE_QUOTE_STALE`; amount or type differing from the quote is `409 FEE_QUOTE_MISMATCH`.
- VAT on fees: whether a fee is subject to VAT and at what rate is a dated `TaxRules` row confirmed with the accountant (`domains/billing/vat-egypt.md`); `VatMinor = HalfUp(FeeMinor × VatBps, 10,000)` per transaction, posted Cr `VatPayable`.
- Free-count promotions ("first 3 transfers a month free") consume a per-identity (keyed national ID hash, across accounts) monthly counter by conditional upsert in the same transaction (`ConsumeLimits`, `domains/fintech/p2p-transfer-limits.md`), keyed by the Cairo month, inside a savepoint so an exhausted free count only means the normal fee; a rolled-back transfer gives the free use back.
- Regulator caps on fees per channel (for example instant bank transfers) are dated rows; a schedule whose `MaxMinor` exceeds the cap is refused when saved, not at transaction time.
- Schedule edits create a new version with `EffectiveFrom` in the future; existing quotes keep their `ScheduleId` until they expire.

### Advanced — adds

- Monthly volume tiers use the customer's or merchant's month-to-date volume read under the same counter row lock, so the tier and the volume increment are one decision.
- Fee sharing (agent or partner commission) is a second set of ledger lines from `FeeRevenue` to the partner's account, computed from the fee already rounded, remainder to the platform.
- Merchant-specific overrides are schedules with a `MerchantId`; resolution order merchant > channel + KYC level > default, stored on the quote.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Transfer 100.00 EGP, schedule 1.50 + 0.5%, min 2.00, max 20.00 | 50 + 150 = 200 piasters, exactly the minimum: fee 2.00 |
| Transfer 0.01 EGP at 0.5%, min 1.00 | Percentage rounds to 0; clamp gives 1.00; a product minimum amount rejects it earlier if set |
| Amount exactly 5,000.00 on a tier boundary `[0, 500000)` / `[500000, …)` | Upper tier (half-open ranges), written in a test |
| 20,000.00 at 0.5% with max 15.00 | Fee 15.00, never 100.00 |
| Quote issued, schedule changes, customer confirms within 10 minutes | Charged as quoted; after expiry `409 FEE_QUOTE_STALE` and the app re-quotes |
| Receiver-paid fee of 3.00 on a 2.00 transfer | `400 VALIDATION_FAILED` on `Amount`; nothing debited |
| Customer uses another customer's or tenant's `QuoteId` | The consuming `UPDATE` filters by `TenantId` and `CustomerId`: `404 FEE_QUOTE_NOT_FOUND`, nothing debited |
| Attacker splits 10,000.00 into 100 transfers of 100.00 to sit in the cheapest tier or under the free count, across several accounts | Per-transaction minimum fee applies to each; the free count is per identity per month (national ID hash, not account); the split is also visible to `domains/fintech/fraud-velocity-rules.md` counters |
| Attacker replays a confirmed transfer request with the same quote and key | Idempotency replay returns the first result; the quote is already `UsedAt`, so a new key with the same quote gets `409 FEE_QUOTE_STALE` |
| Data at 100×: 3,000 quotes a second, 50M quote rows | Schedules (hundreds of rows) cached per version in memory and reloaded on version change; quotes are a single-row insert and a primary-key update; rows older than 7 days deleted in batches of 10,000 by `(ExpiresAt)` index |
| Twice / parallel: the same quote confirmed from two devices at once | The conditional `UPDATE` admits one; the other gets `409 FEE_QUOTE_STALE` (or the replayed result if it carried the same idempotency key) |
| Transactions made before VAT on fees was configured | Not re-taxed; the `TaxRules` row carries `EffectiveFrom`, old journals stay |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TFeeTier = { FromMinor: bigint; ToMinor: bigint | null; FixedMinor: bigint; Bps: bigint; MinMinor: bigint; MaxMinor: bigint | null }

const HalfUp = (N: bigint, D: bigint) => (2n * N + D) / (2n * D)

export function ComputeFee(Amount: bigint, Tiers: TFeeTier[], VatBps: bigint) {
  if (Amount <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  const Tier = Tiers.find((T) => Amount >= T.FromMinor && (T.ToMinor === null || Amount < T.ToMinor))
  if (!Tier) throw new AppError("FEE_SCHEDULE_MISSING", 500)
  let Fee = HalfUp(Amount * Tier.Bps, 10_000n) + Tier.FixedMinor
  if (Fee < Tier.MinMinor) Fee = Tier.MinMinor
  if (Tier.MaxMinor !== null && Fee > Tier.MaxMinor) Fee = Tier.MaxMinor
  return { FeeMinor: Fee, VatMinor: HalfUp(Fee * VatBps, 10_000n) }
}

export const FeeQuotes = pgTable("FeeQuotes", {
  ...BaseColumns,
  CustomerId: uuid("CustomerId").notNull(),
  TxnType: text("TxnType").notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
  FeeMinor: bigint("FeeMinor", { mode: "bigint" }).notNull(),
  VatMinor: bigint("VatMinor", { mode: "bigint" }).notNull(),
  ScheduleId: uuid("ScheduleId").notNull(),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
  UsedAt: timestamp("UsedAt", { withTimezone: true }),
}, (T) => [index().on(T.ExpiresAt)])

export async function ConsumeQuote(Tx: TTx, TenantId: string, CustomerId: string, QuoteId: string, TxnType: string, Amount: bigint) {
  const [Quote] = await Tx.update(FeeQuotes).set({ UsedAt: sql`now()` })
    .where(and(eq(FeeQuotes.Id, QuoteId), eq(FeeQuotes.TenantId, TenantId), eq(FeeQuotes.CustomerId, CustomerId), isNull(FeeQuotes.UsedAt), gt(FeeQuotes.ExpiresAt, sql`now()`)))
    .returning()
  if (!Quote) {
    const [Exists] = await Tx.select({ Id: FeeQuotes.Id }).from(FeeQuotes)
      .where(and(eq(FeeQuotes.Id, QuoteId), eq(FeeQuotes.TenantId, TenantId), eq(FeeQuotes.CustomerId, CustomerId)))
    throw Exists ? new AppError("FEE_QUOTE_STALE", 409) : new AppError("FEE_QUOTE_NOT_FOUND", 404)
  }
  if (Quote.TxnType !== TxnType || Quote.AmountMinor !== Amount) throw new AppError("FEE_QUOTE_MISMATCH", 409)
  return Quote
}
```

The caller runs `ConsumeQuote` first in the transfer's transaction, then debits `Amount + FeeMinor + VatMinor` and posts one journal: Cr receiver `Amount`, Cr `FeeRevenue` `FeeMinor`, Cr `VatPayable` `VatMinor`. A failure later in the transaction rolls the quote back to unused. `ComputeFee` was run for the edge rows above.

Other stacks: the same pure function; the quote is a row consumed by a conditional update in any driver.

## Verify

- [ ] `[M]` A request body carrying `Fee: 0` is charged the schedule's fee.
- [ ] `[M]` Fee 0.5% on 0.01 EGP with min 1.00 charges 1.00; on 20,000.00 with max 15.00 charges 15.00.
- [ ] `[M]` The fee appears as its own `FeeRevenue` posting; the journal sums to zero.
- [ ] `[S]` One quote confirmed twice in parallel debits once; the other gets `409 FEE_QUOTE_STALE`.
- [ ] `[S]` Saving two overlapping schedules for the same key fails on the exclusion constraint.
- [ ] `[A]` A merchant override is chosen over the channel default and its id is stored on the quote.

## Pitfalls

- **Fee computed in the app and sent with the request** → a tampered body pays zero → server computes, client confirms a quote id.
- **Clamping before rounding** → fees one piaster under the minimum → round, then clamp.
- **Recomputing the fee at confirm time from today's schedule** → customer charged more than shown → apply the stored quote.
- **Fee subtracted inside the transfer amount with no posting** → fee revenue invisible in the books → separate `FeeRevenue` line.

## Related

`domains/fintech/wallet-double-entry.md` · `domains/fintech/wallets.md` · `domains/fintech/kyc-onboarding.md` · `domains/billing/vat-egypt.md` · `backend/data/money.md` · `backend/data/effective-dating.md` · `backend/reliability/idempotency.md`
