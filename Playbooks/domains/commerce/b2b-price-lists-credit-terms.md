# B2B price lists and credit terms

- **Situation:** wholesale or B2B ordering ("جملة", "اسعار التجار"): a company account with several buyers, its own price list or contract prices, quantity breaks ("50 كرتونة فاكثر بسعر"), minimum order or pack multiples, buying on credit ("اجل 30 يوم"), credit limit, "the trader ordered above his limit", buyer needs a manager's approval.
- **Skip when:** retail only with public prices and promotions (`domains/commerce/promotions-pricing-rules.md`); quotes negotiated per deal by sales reps (`domains/crm/quotes-approvals.md`); a credit line we lend from, with drawdowns, holds and principal repayments (`domains/fintech/credit-limits.md`). This file covers trade credit on unpaid invoices only.
- **Decision:** the price for a B2B buyer is resolved on the server from the company account taken from the session, in a fixed order (contract price for the variant > the account's single price list with the highest quantity break reached > base price), and snapshotted on the order line with the list id and version; ordering on terms is allowed only while open receivables plus open on-account orders plus this order stay within the credit limit, checked with the account row locked. Price order, terms and codes the owner or project already uses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few trader accounts, one price list each, cash or transfer before shipping |
| Standard | Quantity breaks, contract prices, credit limits and due dates, several buyers per company |
| Advanced | Thousands of accounts, buyer approval chains, credit holds on overdue invoices, price lists in several currencies |

## Rules

### Minimum — always, never cut

- `CompanyAccountId` comes from the buyer's membership in the session, never from the request; a price list, contract or order id of another account or tenant → `404`.
- Prices are resolved at checkout from the database, like retail; the client's price is display only (`domains/commerce/cart-checkout.md`).
- An account has one active price list at a time (`PriceListId` on the account); no "best of several lists" logic.
- Order lines store `UnitPriceMinor`, `PriceSource` (`Contract`, `PriceList`, `Base`), `PriceListId`, `PriceListVersion`.
- Quantities validated at the edge: integer, ≥ the variant's minimum order quantity, a multiple of its pack size, ≤ the per-line cap, at most 200 lines with no repeated variant → else `400 VALIDATION_FAILED` with `Details: [{ Field: "Lines.0.Quantity", Code: "not_pack_multiple", Params: { PackSize: 12, Min: 24 } }]`.

### Standard — adds

- `PriceListItems(TenantId, PriceListId, VariantId, MinQuantity, PriceMinor)` with `PRIMARY KEY (TenantId, PriceListId, VariantId, MinQuantity)`; a break applies from its `MinQuantity` inclusive; the line uses the row with the largest `MinQuantity <= Quantity`.
- A price list edit creates a new `Version`; open carts reprice at checkout (`409 PRICE_CHANGED` when the total moves); placed orders never change.
- Credit check in the order transaction (the same `409 CREDIT_LIMIT_EXCEEDED` code and lock-then-check rule as `domains/fintech/credit-limits.md`; a lowered limit never claws back, it only blocks new on-account orders): `SELECT … FROM "CompanyAccounts" WHERE "TenantId" = $t AND "Id" = $a FOR UPDATE`, then exposure = open receivables (`domains/accounting/accounts-receivable.md`) + placed-but-not-invoiced on-account orders + this order; above `CreditLimitMinor` → `409 CREDIT_LIMIT_EXCEEDED` with the available amount.
- An account with an invoice overdue more than `HoldAfterDays` (default 30, Cairo dates) is on credit hold (`CreditHold` set by a daily job with the overdue condition in its `UPDATE`, cleared in the transaction of the payment that clears it) → on-account orders `409 CREDIT_HOLD`; prepaid orders still allowed.
- Payment terms (`Net 30`) set the invoice `DueDate` from the invoice date in `Africa/Cairo`; terms are copied onto the order, so changing an account's terms affects only new orders.
- Credit limit and terms changes need the `Accounts.ManageCredit` permission and are audit-logged (`backend/auth/rbac.md`, `backend/data/audit-log.md`).

### Advanced — adds

- Buyer roles inside the company (`Buyer`, `Approver`, `Admin`): orders above a buyer's limit wait as `PendingApproval` (`backend/workflows/approvals.md`) and do not count against credit until approved.
- Price lists in USD for an EGP store are allowed only when the order and invoice are in that currency (`domains/accounting/multi-currency.md`); never converted silently.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Breaks at 1, 10 and 50; quantity 50 | The 50 row applies (inclusive lower bound) |
| Contract price and a price-list break both exist for the variant | Contract price wins, `PriceSource = 'Contract'` |
| Variant missing from the account's price list | Base price, `PriceSource = 'Base'`; never "not for sale" unless the list is marked exclusive |
| Quantity 13 with pack size 12, or below the minimum of 24 | `400 VALIDATION_FAILED`; `Details` names the line with `Params: { PackSize: 12, Min: 24 }` |
| Limit 100,000 EGP, open invoices 80,000, order of 25,000 on terms | `409 CREDIT_LIMIT_EXCEEDED`, available 20,000 |
| Credit limit lowered below current exposure | Existing orders and invoices untouched; available shown as 0, never negative; new on-account orders refused until exposure falls |
| Buyer of company A requests company B's price list or order by id | `404`; the lookup is scoped by the session's account |
| Price list expired at Cairo midnight while the cart was open | Checkout uses the new resolution; total moved → `409 PRICE_CHANGED` |
| Data at 100× (2,000 accounts, 50,000 variants, 1M price-list rows) | Never materialise per account; resolve a 200-line cart in one query on `(TenantId, PriceListId, VariantId, MinQuantity)` with `inArray` over the variant ids; contract prices in a second indexed query |
| Twice / parallel: two buyers of one company place on-account orders that together pass the limit | Account row locked: the second sees the first order's exposure and gets `409 CREDIT_LIMIT_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolvePrices(Tx: Tx, TenantId: string, Account: { Id: string; PriceListId: string | null; PriceListVersion: number | null }, Lines: { VariantId: string; Quantity: number }[]) {
  if (Lines.length > 200 || new Set(Lines.map((L) => L.VariantId)).size !== Lines.length || !Lines.every((L) => IsUuid(L.VariantId) && Number.isSafeInteger(L.Quantity) && L.Quantity > 0)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "too_many_or_repeated", Params: { Max: 200 } }])
  const Ids = Lines.map((L) => L.VariantId)
  if (Ids.length === 0) return []
  const Base = await Tx.select({ VariantId: ProductVariants.Id, PriceMinor: ProductVariants.PriceMinor }).from(ProductVariants)
      .where(and(eq(ProductVariants.TenantId, TenantId), inArray(ProductVariants.Id, Ids), eq(ProductVariants.IsDeleted, false)))
  const Contracts = await Tx.select({ VariantId: ContractPrices.VariantId, PriceMinor: ContractPrices.PriceMinor }).from(ContractPrices)
      .where(and(eq(ContractPrices.TenantId, TenantId), eq(ContractPrices.CompanyAccountId, Account.Id), inArray(ContractPrices.VariantId, Ids)))
  const Breaks = Account.PriceListId === null ? [] : await Tx.select({ VariantId: PriceListItems.VariantId, MinQuantity: PriceListItems.MinQuantity, PriceMinor: PriceListItems.PriceMinor })
      .from(PriceListItems)
      .where(and(eq(PriceListItems.TenantId, TenantId), eq(PriceListItems.PriceListId, Account.PriceListId), inArray(PriceListItems.VariantId, Ids)))
      .orderBy(desc(PriceListItems.MinQuantity))
  return Lines.map((L) => {
    const BaseRow = Base.find((B) => B.VariantId === L.VariantId)
    if (!BaseRow) throw new AppError("VARIANT_NOT_FOUND", 404)
    const Contract = Contracts.find((C) => C.VariantId === L.VariantId)
    if (Contract) return { ...L, UnitPriceMinor: Contract.PriceMinor, PriceSource: "Contract" as const }
    const Break = Breaks.find((B) => B.VariantId === L.VariantId && B.MinQuantity <= L.Quantity)
    if (Break) return { ...L, UnitPriceMinor: Break.PriceMinor, PriceSource: "PriceList" as const, PriceListId: Account.PriceListId, PriceListVersion: Account.PriceListVersion }
    return { ...L, UnitPriceMinor: BaseRow.PriceMinor, PriceSource: "Base" as const }
  })
}

export async function CheckCredit(Tx: Tx, TenantId: string, AccountId: string, OrderTotalMinor: bigint) {
  const [Acc] = await Tx.select({ Limit: CompanyAccounts.CreditLimitMinor, OnHold: CompanyAccounts.CreditHold })
    .from(CompanyAccounts).where(and(eq(CompanyAccounts.TenantId, TenantId), eq(CompanyAccounts.Id, AccountId))).for("update")
  if (!Acc) throw new AppError("ACCOUNT_NOT_FOUND", 404)
  if (Acc.OnHold) throw new AppError("CREDIT_HOLD", 409)
  const Exposure = await OpenExposure(Tx, TenantId, AccountId)
  if (Exposure + OrderTotalMinor > Acc.Limit) throw new AppError("CREDIT_LIMIT_EXCEEDED", 409, { AvailableMinor: (Acc.Limit > Exposure ? Acc.Limit - Exposure : 0n).toString() })
}
```

`OpenExposure` sums open invoice amounts and uninvoiced on-account orders by indexed `(TenantId, CompanyAccountId, Status)` queries, after the lock, so it sees every committed order. The cart merges lines per variant before pricing (a duplicate variant here is `400`), so a break is reached on the total quantity. For very large carts build maps instead of `find`. An account with hundreds of on-account orders a day keeps a cached `ExposureMinor` changed in the same transaction as each order, invoice and payment, as `domains/fintech/credit-limits.md` does with `UsedMinor`.

Other stacks: same order of resolution; ERP-backed price lists are read through the same function so checkout has one source.

## Verify

- [ ] `[M]` A buyer sending another account's id in the body still gets their own prices.
- [ ] `[M]` Quantity 50 on breaks 1/10/50 uses the 50 price; the line stores the list version.
- [ ] `[S]` Two parallel on-account orders that together pass the limit: one 409.
- [ ] `[S]` An invoice 31 days overdue blocks on-account orders with `CREDIT_HOLD`.
- [ ] `[A]` An order above the buyer's own limit waits for approval and does not count as exposure until approved.

## Pitfalls

- **Account id from the body or query string** → a trader sees a competitor's prices → session membership.
- **"Best price of all lists"** → unpredictable margins → one list per account plus contracts.
- **Credit check without a lock** → two orders both pass → lock the account row.
- **Price lists copied per customer** → millions of rows and drift → shared lists plus contract overrides.

## Related

`domains/accounting/accounts-receivable.md` · `domains/commerce/cart-checkout.md` · `domains/commerce/product-variants-skus.md` · `backend/auth/rbac.md` · `backend/workflows/approvals.md` · `backend/data/money.md` · `domains/fintech/credit-limits.md`
