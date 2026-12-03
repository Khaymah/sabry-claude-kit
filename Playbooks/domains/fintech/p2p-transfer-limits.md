# P2P transfer limits

- **Situation:** wallet-to-wallet or send-to-phone transfers with regulatory and product limits: per transaction, per day, per month, count and amount, for the sender and for the receiver, by KYC level, "الحد اليومي للتحويل", "المستلم وصل للحد", showing the remaining limit, a temporary limit increase, one person using several accounts to get several limits, sending to a number that has no wallet yet.
- **Skip when:** the transfer mechanics themselves (`domains/fintech/wallets.md`); fraud velocity and risk scoring (`domains/fintech/fraud-velocity-rules.md`); KYC levels and how a customer reaches one (`domains/fintech/kyc-onboarding.md`, whose `ConsumeDailyLimit` this file generalises to both sides and to identities).
- **Decision:** limits are dated rows per KYC level, direction (`Out`, `In`) and period (transaction, Cairo day, Cairo month), counted per identity (keyed national ID hash) rather than per account, and consumed inside the transfer's transaction by conditional upserts on `IdentityPeriodTotals` for the sender's `Out` and the receiver's `In` rows, locked in a fixed key order, so a refused or rolled-back transfer uses no limit. Limit values and which transaction types count toward them come from current CBE rules and the licence holder, confirmed by the compliance officer as dated rows; names and codes the project uses win, while server-side enforcement, identity aggregation, atomic consumption and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One wallet type, sender daily and monthly limits per KYC level |
| Standard | Receiver limits and maximum balance, identity aggregation, remaining-limit display, send to unregistered numbers |
| Advanced | Temporary increases, segment-specific limits (merchants, agents), rolling windows beside calendar ones |

## Rules

### Minimum — always, never cut

- `TransferLimits (TenantId, KycLevel, Direction, Period, MaxCount, MaxAmountMinor, EffectiveFrom)`; the row in force is the latest `EffectiveFrom <= today` (Cairo). Values in code are only test fixtures.
- `IdentityPeriodTotals (TenantId, IdentityKey, Direction, PeriodKey, Count, AmountMinor)` unique `(TenantId, IdentityKey, Direction, PeriodKey)`; `PeriodKey` is `D:2026-12-03` or `M:2026-12` from the Cairo calendar, never the business date (`domains/fintech/end-of-day-cutoffs.md`).
- `IdentityKey` is the keyed national ID hash from KYC; accounts without verified identity use `acct:<WalletId>` and the lowest level's limits.
- Consumption is a conditional upsert per row: insert only if the amount alone fits, update only `WHERE "Count" + 1 <= MaxCount AND "AmountMinor" + $a <= MaxAmountMinor`. No row back is a refusal. All rows for one transfer are upserted in sorted key order, in the transfer's transaction, after both wallets are locked (`domains/fintech/wallets.md`).
- Sender over a limit: `409 TRANSFER_LIMIT_EXCEEDED` with `Details: { Period, Direction: "Out" }`; the app reads what is left from the remaining-limits endpoint. Receiver over a limit or over `MaxBalanceMinor`: `409 RECIPIENT_CANNOT_RECEIVE` with no figures, because the receiver's limits are not the sender's business. The sender is never debited in either case.
- Every transfer takes an idempotency key (`backend/reliability/idempotency.md`); a replay returns the first result and consumes nothing.
- Amount is a positive integer in piasters at most the per-transaction maximum; zero, negative, fractional or a 20-digit string is `400 VALIDATION_FAILED`.

### Standard — adds

- Recipient by phone goes through `NormalizePhone` (`domains/egypt/phone-numbers.md`); the confirm screen shows a masked name ("أحمد م***"), never the full name or the balance.
- Which transaction types count toward which limits (`P2P`, `CashOut`, `BillPay`, `MerchantPay`) is a dated `LimitScopes` row; a type with no row counts toward nothing only if compliance wrote that down.
- A later reversal (a separate transaction) does not restore the period's usage unless the owner says so; restoring would let a pair cycle money past the limit.
- Remaining limits for display come from the same rows and the same limit row: `MaxAmountMinor - AmountMinor`, floored at 0.
- Send to an unregistered number: the sender's `Out` limit is consumed at send, funds go to a `PendingClaims` hold with an expiry (default 7 days); the receiver's `In` limit is consumed at claim. An expired claim refunds the sender by a reversing entry.
- A KYC upgrade applies the new level's limits at once; today's usage is kept, never reset.
- A new device or changed phone number lowers the `Out` limits for the configured cooling hours (`security/account-takeover-signals.md`).

### Advanced — adds

- Temporary increases are `LimitOverrides (IdentityKey, Direction, Period, MaxAmountMinor, ExpiresAt, ApprovedBy, Reason)`, approved by compliance, audited, used before the level's row while unexpired.
- Rolling windows ("last 24 hours") use hourly buckets as in `domains/fintech/fraud-velocity-rules.md`, beside the calendar rows, when compliance requires them.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Daily limit 30,000.00, used 25,000.00, transfer of exactly 5,000.00 | Allowed (`<=`); a further 0.01 is `409 TRANSFER_LIMIT_EXCEEDED`; the remaining-limit screen shows 0 |
| Transfer at 23:59 and another at 00:01 Cairo | Two daily keys; the monthly key is shared; on the first of the month both keys change |
| Limit row lowered at noon by a new circular | New row with `EffectiveFrom`; today's usage is compared with the new maximum; nothing already sent is reversed |
| Receiver's wallet would pass its maximum balance | `409 RECIPIENT_CANNOT_RECEIVE`, no figures; sender not debited; the sender's `Out` usage rolls back with the transaction |
| One person with three accounts (two SIMs, one family member's ID refused at KYC) sends 30,000.00 from each | Accounts with the same `IdentityKey` share one row; the second account's transfer is refused; unverified accounts sit at the lowest limits |
| Attacker takes over an account and empties it to many new recipients, or replays a captured request | New-device cooling lowers `Out` limits; the fraud rules count new beneficiaries; the replay returns the first transfer by idempotency key |
| Attacker splits 100,000.00 into 1,000 transfers of 100.00 | Daily count and amount limits both apply; the count limit stops it first |
| Customer passes another tenant's wallet id or a phone number in another tenant | Recipient lookup is tenant-filtered: `404 RECIPIENT_NOT_FOUND`; no limit consumed |
| Data at 100×: 3,000 transfers a second | Four single-row upserts on the unique index per transfer (sender day/month, receiver day/month); rows older than 13 months deleted in batches of 10,000 through an index on `(PeriodKey)`; no sum over ledger entries |
| Twice / parallel: A sends to B and B sends to A at the same moment, near their limits | Wallets locked in `Id` order, counter rows upserted in sorted key order: no deadlock; each counter admits exactly what fits |
| Twice / parallel: twenty transfers from one identity whose sum passes the daily limit | The conditional update admits transfers until the next would pass; the rest get `409 TRANSFER_LIMIT_EXCEEDED` |
| Usage before this table existed | Counters start empty on go-live day; the first month is enforced from the go-live date and compliance is told |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const IdentityPeriodTotals = pgTable("IdentityPeriodTotals", {
  TenantId: uuid("TenantId").notNull(),
  IdentityKey: text("IdentityKey").notNull(),
  Direction: text("Direction").notNull(),
  PeriodKey: text("PeriodKey").notNull(),
  Count: integer("Count").notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
}, (T) => [uniqueIndex().on(T.TenantId, T.IdentityKey, T.Direction, T.PeriodKey)])

export type TLimitCheck = { IdentityKey: string; Direction: "Out" | "In" | "Cashback" | "Invest"; PeriodKey: string; MaxCount: number; MaxAmountMinor: bigint }

export async function ConsumeLimits(Tx: TTx, TenantId: string, Amount: bigint, Checks: TLimitCheck[]) {
  const KeyOf = (C: TLimitCheck) => `${C.IdentityKey}|${C.Direction}|${C.PeriodKey}`
  const Sorted = [...Checks].sort((A, B) => (KeyOf(A) < KeyOf(B) ? -1 : KeyOf(A) > KeyOf(B) ? 1 : 0))
  for (const C of Sorted) {
    const Refuse = () => C.Direction === "Out"
      ? new AppError("TRANSFER_LIMIT_EXCEEDED", 409, { Period: C.PeriodKey, Direction: "Out" })
      : new AppError("RECIPIENT_CANNOT_RECEIVE", 409)
    if (Amount > C.MaxAmountMinor || C.MaxCount < 1) throw Refuse()
    const Rows = await Tx.insert(IdentityPeriodTotals)
      .values({ TenantId, IdentityKey: C.IdentityKey, Direction: C.Direction, PeriodKey: C.PeriodKey, Count: 1, AmountMinor: Amount })
      .onConflictDoUpdate({
        target: [IdentityPeriodTotals.TenantId, IdentityPeriodTotals.IdentityKey, IdentityPeriodTotals.Direction, IdentityPeriodTotals.PeriodKey],
        set: { Count: sql`${IdentityPeriodTotals.Count} + 1`, AmountMinor: sql`${IdentityPeriodTotals.AmountMinor} + ${Amount}` },
        setWhere: sql`${IdentityPeriodTotals.Count} + 1 <= ${C.MaxCount} AND ${IdentityPeriodTotals.AmountMinor} + ${Amount} <= ${C.MaxAmountMinor}`,
      })
      .returning({ AmountMinor: IdentityPeriodTotals.AmountMinor })
    if (!Rows.length) throw Refuse()
  }
}

export const PeriodKeys = (At: Date) => {
  const Day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(At)
  return { Day: `D:${Day}`, Month: `M:${Day.slice(0, 7)}` }
}
```

The transfer locks both wallets, calls `ConsumeLimits` with four checks (sender `Out` day and month, receiver `In` day and month, each with its level's row), then debits and credits as in `domains/fintech/wallets.md` and posts the journal.

Other stacks: `INSERT … ON CONFLICT … DO UPDATE … WHERE` per row, in a fixed key order, inside the transfer's transaction.

## Verify

- [ ] `[M]` 20 parallel transfers from one identity across two of its accounts: accepted total never passes the daily limit.
- [ ] `[M]` A refusal on the receiver side returns `409 RECIPIENT_CANNOT_RECEIVE` with no amounts and the sender keeps the money.
- [ ] `[M]` A replayed transfer consumes the limit once.
- [ ] `[S]` A transfer at 23:59 and one at 00:01 Cairo use different daily rows.
- [ ] `[S]` An expired claim to an unregistered number refunds the sender once.
- [ ] `[A]` A temporary increase stops applying at `ExpiresAt` without a deploy.

## Pitfalls

- **Limit keyed by account** → one person opens accounts until the limit stops mattering → identity key.
- **Summing today's ledger then debiting** → parallel transfers pass together → conditional upsert in the transfer transaction.
- **Counting the limit in a separate transaction** → a failed transfer still eats the allowance, or a rollback leaves it unchecked → same transaction.
- **Telling the sender the receiver's remaining limit** → leaks another customer's data → generic `RECIPIENT_CANNOT_RECEIVE`.

## Related

`domains/fintech/wallets.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/fintech/end-of-day-cutoffs.md` · `domains/egypt/phone-numbers.md` · `security/account-takeover-signals.md` · `backend/reliability/idempotency.md`
