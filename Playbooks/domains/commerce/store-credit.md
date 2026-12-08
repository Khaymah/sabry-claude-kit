# Store credit

- **Situation:** "رصيد في المتجر", refunding a return as store credit instead of cash, goodwill credit after a late delivery, promotional credit that expires ("50 جنيه رصيد لحد آخر الشهر"), paying part of an order with credit, refunding an order that was paid partly with credit, a COD order using credit then refused, staff giving credit to friends, "my credit disappeared".
- **Skip when:** codes anyone can redeem (`domains/commerce/gift-cards.md`); points that convert to discounts (`domains/commerce/loyalty-points.md`); a general money wallet with top-ups and transfers (`domains/fintech/wallets.md`, whose ledger this file builds on).
- **Decision:** store credit is a per-customer wallet (`Wallets` + append-only `LedgerEntries` of `domains/fintech/wallets.md`) whose balance is made of grants (`StoreCreditGrants` with source, remaining amount and optional expiry); spending locks the wallet row, consumes grants soonest-expiring first, records `StoreCreditUsages(OrderId, GrantId, AmountMinor)` and debits the wallet by a guarded relative update in the order transaction, and every refund or cancellation gives credit back to the same grants from those usage rows. Credit is a tender after the total, never cashed out or transferred. Expiry by source, cash-out rules and tax treatment are the owner's, lawyer's and accountant's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Refunds as credit only, no expiry, credit spent at checkout |
| Standard | Goodwill and promotional credit with expiry, partial use, refunds and COD refusals on credit-paid orders |
| Advanced | Approval workflow for staff grants, liability reporting, credit in several currencies or stores |

## Rules

### Minimum — always, never cut

- One wallet per `(TenantId, CustomerId, Currency)`, unique; `Balance` changes only with a ledger entry in the same transaction, by a guarded relative update; no row back → `409 INSUFFICIENT_FUNDS` (`domains/fintech/wallets.md`).
- The amount to spend is validated at the edge (positive integer minor units, at most the order's amount due → else `400 VALIDATION_FAILED`); the server caps it, the client never sets the balance or the grant.
- Credit is applied after the order total as a tender (`domains/commerce/checkout-tax-shipping-totals.md`): it lowers `AmountDueMinor` and `CodAmountMinor`, never `SubtotalMinor` or the VAT base.
- Every grant, usage and ledger query or update carries `TenantId`; a customer route also filters by the caller's `CustomerId`; another customer's wallet → `404 WALLET_NOT_FOUND`.
- No cash-out and no transfer between customers unless the owner and lawyer say so; credit cannot buy gift cards (an easy way to launder refunds into codes).

### Standard — adds

- Grants: `StoreCreditGrants(TenantId, WalletId, Source, AmountMinor, RemainingMinor, ExpiresAt, CreatedAt)` with `CHECK ("RemainingMinor" BETWEEN 0 AND "AmountMinor")`; `Balance` equals the sum of `RemainingMinor`. Default expiry: `Refund` never (it was the customer's money; confirm with the lawyer), `Goodwill` 12 months, `Promotion` the campaign's end, all as tenant settings.
- Spending order: soonest `ExpiresAt` first (`NULLS LAST`), then `CreatedAt`, then `Id`; all grant updates of a wallet happen under that wallet's row lock.
- Refund of an order paid partly with credit: by default the credit part returns to credit first (to the same grants, by reversing its usage rows), the rest to the original payment method (`backend/data/money.md` refund allocations); the owner may choose card first. A grant that has expired in the meantime is returned as a new grant expiring after the owner's grace period (default 30 days).
- COD order with credit refused or cancelled: the usage rows are reversed in the same transaction as the cancellation; nothing to collect.
- Expiry job: grants past `ExpiresAt` with `RemainingMinor > 0` get an `Expiry` debit entry and `RemainingMinor = 0` in one transaction per wallet, batches of 500 (`backend/reliability/background-jobs.md`); checkout already ignores expired grants before the job runs, and the displayed balance excludes them.
- Staff grants need a reason and a permission (`backend/auth/rbac.md`), are audited (`backend/data/audit-log.md`), and above a per-staff daily limit go to approval (`backend/workflows/approvals.md`).
- Outstanding credit is a liability in the books, posted by the accountant's rules (`domains/accounting/journal-entries.md`); promotional credit's VAT treatment is the accountant's dated setting.

### Advanced — adds

- Liability report per month: opening balance, granted by source, spent, expired, closing; must equal the sum of wallet balances (`domains/fintech/wallet-double-entry.md`).
- Credit per currency or store; never converted between currencies.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Wallet has 100 (refund, no expiry) + 50 (promotion, ends Friday); order uses 120 | 50 promotion first, then 70 from the refund grant; two usage rows |
| Customer asks to use 500 with 300 available | `409 INSUFFICIENT_FUNDS { AvailableMinor: "30000" }`; nothing debited |
| Order 400 paid with 150 credit + 250 card, fully returned | 150 back to the same grants, 250 refunded to the card; ledger shows both |
| Same return, but the promotional grant expired yesterday | Its part comes back as a new grant expiring in 30 days (owner's setting) |
| COD order 300 with 100 credit, refused at the door | Usage reversed, wallet back to its previous balance; courier collected nothing, `CodAmountMinor` was 200 |
| Staff grants 5,000 goodwill credit above the daily limit | Request goes to approval; no credit until approved |
| Customer sends another customer's wallet or customer id to the spend or balance route | Spend ignores it: the wallet is found by the session's `CustomerId`; a balance or history route with a foreign wallet id → `404 WALLET_NOT_FOUND` |
| Old "credit" kept as one number on the customer row | Migrated into one `Refund` grant per customer with no expiry and an opening ledger entry; the column dropped after the balances match |
| Data at 100× (500k wallets, monthly expiry of 80k grants) | Expiry job on partial index `(ExpiresAt) WHERE "RemainingMinor" > 0`, 500 per batch, one transaction per wallet; checkout reads only that customer's live grants by `(TenantId, WalletId)` |
| Twice / parallel: two checkouts spend the same credit at the same moment | Wallet row lock serialises them; the second sees the reduced grants and gets `409 INSUFFICIENT_FUNDS` if short |
| Twice / parallel: place-order retried with the same idempotency key | One order, one set of usages; the ledger key `order:{OrderId}` is unique per wallet |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const StoreCreditGrants = pgTable("StoreCreditGrants", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  WalletId: uuid("WalletId").notNull(),
  Source: text("Source").$type<"Refund" | "Goodwill" | "Promotion">().notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
  RemainingMinor: bigint("RemainingMinor", { mode: "bigint" }).notNull(),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull(),
}, (T) => [check("GrantRemaining", sql`${T.RemainingMinor} BETWEEN 0 AND ${T.AmountMinor}`)])

export const StoreCreditUsages = pgTable("StoreCreditUsages", {
  TenantId: uuid("TenantId").notNull(),
  GrantId: uuid("GrantId").notNull(),
  OrderId: uuid("OrderId").notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.OrderId, T.GrantId] })])

export async function SpendStoreCredit(Tx: TTx, TenantId: string, CustomerId: string, Currency: string, OrderId: string, WantedMinor: bigint, Now: Date) {
  if (WantedMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "StoreCreditMinor", Code: "too_small" }])
  const [Wallet] = await Tx.select({ Id: Wallets.Id }).from(Wallets)
    .where(and(eq(Wallets.TenantId, TenantId), eq(Wallets.OwnerId, CustomerId), eq(Wallets.Currency, Currency), eq(Wallets.Status, "Active"))).for("update")
  if (!Wallet) throw new AppError("INSUFFICIENT_FUNDS", 409)
  const Grants = await Tx.select({ Id: StoreCreditGrants.Id, Remaining: StoreCreditGrants.RemainingMinor }).from(StoreCreditGrants)
    .where(and(eq(StoreCreditGrants.TenantId, TenantId), eq(StoreCreditGrants.WalletId, Wallet.Id), gt(StoreCreditGrants.RemainingMinor, 0n),
      or(isNull(StoreCreditGrants.ExpiresAt), gt(StoreCreditGrants.ExpiresAt, Now))))
    .orderBy(sql`${StoreCreditGrants.ExpiresAt} ASC NULLS LAST`, asc(StoreCreditGrants.CreatedAt), asc(StoreCreditGrants.Id))
  let Left = WantedMinor
  const Usages: { GrantId: string; AmountMinor: bigint }[] = []
  for (const G of Grants) {
    if (Left === 0n) break
    const Take = G.Remaining < Left ? G.Remaining : Left
    Usages.push({ GrantId: G.Id, AmountMinor: Take })
    Left -= Take
  }
  if (Left > 0n) throw new AppError("INSUFFICIENT_FUNDS", 409, { AvailableMinor: String(WantedMinor - Left) })
  const Values = sql.join(Usages.map((U) => sql`(${U.GrantId}::uuid, ${U.AmountMinor}::bigint)`), sql`, `)
  await Tx.execute(sql`UPDATE "StoreCreditGrants" G SET "RemainingMinor" = G."RemainingMinor" - V."Amount"
    FROM (VALUES ${Values}) AS V("Id", "Amount") WHERE G."TenantId" = ${TenantId} AND G."Id" = V."Id"`)
  await Tx.insert(StoreCreditUsages).values(Usages.map((U) => ({ TenantId, OrderId, ...U })))
  const [After] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} - ${WantedMinor}` })
    .where(and(eq(Wallets.TenantId, TenantId), eq(Wallets.Id, Wallet.Id), sql`${Wallets.Balance} - ${Wallets.Held} >= ${WantedMinor}`))
    .returning({ Balance: Wallets.Balance })
  if (!After) throw new AppError("INSUFFICIENT_FUNDS", 409)
  await Tx.insert(LedgerEntries).values({ TenantId, WalletId: Wallet.Id, Amount: -WantedMinor, BalanceAfter: After.Balance, ReferenceType: "Order", ReferenceId: OrderId, IdempotencyKey: `order:${OrderId}` })
}
```

`Wallets` and `LedgerEntries` are those of `domains/fintech/wallets.md`. The wallet row lock comes first, so the grant reads and updates that follow cannot race; the final guarded wallet update is a second safety net. Reversal on refund reads the order's usage rows and adds the amounts back under the same lock.

Other stacks: any ORM with row locks; a single "credit balance" column without grants cannot expire promotional money correctly.

## Verify

- [ ] `[M]` Two parallel spends of the full balance: one succeeds, balance never negative.
- [ ] `[M]` Applying credit leaves the order's `TaxMinor` unchanged.
- [ ] `[S]` Sum of `RemainingMinor` per wallet equals `Balance` after spends, refunds and expiry.
- [ ] `[S]` A refused COD order with credit restores the exact grants used.
- [ ] `[A]` The monthly liability report closes to the sum of wallet balances.

## Pitfalls

- **Credit treated as a discount** → VAT base reduced, liability never recorded → tender after total.
- **One balance column with no grants** → cannot expire promotional credit without touching refund money → grants.
- **Refund always to card** → the customer gets cash for money they spent as credit → return credit to credit first.
- **Expiry only by the nightly job** → expired credit spent in the hours before it runs → checkout ignores expired grants.

## Related

`domains/fintech/wallets.md` · `domains/commerce/gift-cards.md` · `domains/commerce/returns.md` · `domains/commerce/checkout-tax-shipping-totals.md` · `domains/billing/refunds.md` · `backend/workflows/approvals.md`
