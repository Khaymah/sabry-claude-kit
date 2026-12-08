# Multi-store and multi-currency storefronts

- **Situation:** one company running several storefronts (a brand site and an outlet, Egypt and a Gulf site, a wholesale portal), each with its own domain, language, currency and prices; "show prices in SAR/USD", "the dollar rate changed, do we reprice?", a customer switching currency with items in the cart, coupons that say "100 EGP off" used on the USD site, stock shared between stores, reports across currencies.
- **Skip when:** one store, one currency (most Egyptian shops); separate companies on our platform are tenants (`backend/data/multi-tenancy.md`, `domains/saas/white-label.md`); accounting for foreign-currency documents is `domains/accounting/multi-currency.md`.
- **Decision:** a `Stores` row (inside the tenant) owns host, currency, language, price list and tax and shipping settings; the request's store comes from the host, never from a client parameter; every price a store charges is an explicit row in its price list in its own currency (generated from EGP by a reviewed job when the owner wants, with the rate stored), never a live conversion at checkout; carts and orders belong to one store and one currency, and a variant without a price in that list is not sellable there. Store fields, rounding of converted prices and codes are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two storefronts in EGP with different price lists |
| Standard | A second currency, per-store tax and shipping, store-scoped promotions |
| Advanced | Several countries: per-country VAT, duties, gateways per currency, consolidated reporting |

## Rules

### Minimum — always, never cut

- Store resolution: the request host goes through `NormaliseHost` and the cached active-host lookup of `domains/saas/white-label.md`; the matched `TenantDomains` row's `StoreId` names the store (one host table for tenants and stores, ownership enforced there). Unknown host, a host with no `StoreId`, or an inactive store → `404 STORE_NOT_FOUND`, cached negatively. `TenantId` comes from the store row, never from a header or query parameter. When the project already resolves hosts through white-label's `TenantDomains`, the store is a `StoreId` on that row, not a second host table.
- Prices: `PriceListItems(TenantId, PriceListId, VariantId, PriceMinor)` with `PRIMARY KEY (TenantId, PriceListId, VariantId)`; the store's currency defines the unit; exponents from the table in `backend/data/money.md` (`KWD` has 3 decimals, `JPY` 0).
- A cart line is priced from the current store's list at checkout; a variant missing from it → `409 CART_INVALID` with `Reason: "NOT_SOLD_IN_STORE"`, never a fallback conversion of the EGP price.
- Orders store `StoreId` and `Currency`; every amount on the order, its lines, refunds and invoices is in that currency, and different currencies are never added together (`backend/data/money.md`).
- The payment is created in the order's currency and the callback is checked for amount and currency (`domains/payments-egypt/gateway-checkout.md`); a gateway that cannot charge that currency is not offered in that store.

### Standard — adds

- Converted price lists: a job computes `round_to_price_point(EGP price × rate)` per variant for the target list, stores the rate, its source and date on a `PriceListRuns` row, and writes rows only after an admin approves the run; existing carts reprice at checkout (`409 PRICE_CHANGED` if their total moved). Price points (whole units, `.99`, `.95`) are the owner's rule.
- Switching currency means switching store: the cart moves to the target store's list, lines without a price there are marked unavailable; amounts are never converted in place.
- Promotions and coupons carry `StoreId` (or a store list); fixed-amount benefits are per currency (`AmountMinor` + `Currency`), so a 100 EGP coupon never applies to a USD cart; percentage benefits may span stores (`domains/commerce/promotions-pricing-rules.md`).
- Tax per store: `PricesIncludeVat`, the tax-rate set and the tax point are store settings snapshotted on the order; foreign stores' tax rules (zero-rated exports, destination VAT) are confirmed by the accountant as dated rows.
- Shipping zones per store (`domains/commerce/shipping.md`); stock comes from the warehouses linked to the store's channel (`domains/inventory/multi-warehouse-allocation.md`).
- Reports per store in its currency; cross-currency totals use the functional-currency amounts stored with the rate of the order date (`domains/accounting/multi-currency.md`), never today's rate.
- Order numbers per tenant by default (`NextNumber`), optionally prefixed per store.

### Advanced — adds

- Per-country stores: duties and import VAT shown at checkout or charged on delivery as the owner states; gateway per currency; local addresses per country.
- Price-list inheritance (outlet = main − 20%) generated into rows by the same reviewed job, not computed at request time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request to `shop.example.com` with `?StoreId=` of another tenant's store | Store comes from the host; the parameter is ignored |
| Host header `evil.com` or an unknown subdomain | `404 STORE_NOT_FOUND`; no default tenant |
| Variant priced in EGP list but not in the USD list | USD store shows it unavailable; checkout `409 CART_INVALID` (`NOT_SOLD_IN_STORE`) |
| USD rate moves 8% overnight | Nothing changes until a price-list run is approved; then carts reprice at checkout with `409 PRICE_CHANGED` |
| "100 EGP off" coupon typed on the USD store | Rejected with the coupon code the project already uses (`COUPON_UNAVAILABLE` in `domains/billing/coupons.md`); never converted to dollars |
| KWD store, price `"12.345"` | Parsed with exponent 3 to `12345`; `"12.3456"` → `400` |
| Partial refund of a USD order | Refund rows in USD against the USD payment; never an EGP amount converted at today's rate |
| Admin of store A edits store B's price list in the same tenant without permission | `404 PRICE_LIST_NOT_FOUND` through store-scoped access (`backend/auth/scoped-access.md`) |
| Data at 100× (5 stores × 200,000 variants = 1M price rows) | Primary key `(PriceListId, VariantId)` answers a cart in one `inArray` query; converted lists written by the job in batches of 5,000 per transaction |
| Twice / parallel: two admins approve the same price-list run | Guarded `UPDATE "PriceListRuns" SET "Status" = 'Applied' WHERE "Status" = 'Pending'`: one applies, the other `409 RUN_ALREADY_APPLIED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Stores = pgTable("Stores", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Currency: text("Currency").notNull(),
  PriceListId: uuid("PriceListId").notNull(),
  PricesIncludeVat: boolean("PricesIncludeVat").notNull(),
  IsActive: boolean("IsActive").notNull().default(true),
}, (T) => [index("StoresTenant").on(T.TenantId)])

export const PriceListItems = pgTable("PriceListItems", {
  TenantId: uuid("TenantId").notNull(),
  PriceListId: uuid("PriceListId").notNull(),
  VariantId: uuid("VariantId").notNull(),
  PriceMinor: bigint("PriceMinor", { mode: "bigint" }).notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.PriceListId, T.VariantId] })])

export async function ResolveStore(Host: string) {
  const Domain = await CachedActiveDomain(NormaliseHost(Host))
  if (!Domain?.StoreId) throw new AppError("STORE_NOT_FOUND", 404)
  const [Store] = await db.select().from(Stores).where(and(eq(Stores.TenantId, Domain.TenantId), eq(Stores.Id, Domain.StoreId), eq(Stores.IsActive, true)))
  if (!Store) throw new AppError("STORE_NOT_FOUND", 404)
  return Store
}

export async function PriceLinesForStore(Store: typeof Stores.$inferSelect, Lines: { VariantId: string; Quantity: number }[]) {
  const Ids = [...new Set(Lines.map((L) => L.VariantId))]
  const Rows = Ids.length === 0 ? [] : await db.select({ VariantId: PriceListItems.VariantId, PriceMinor: PriceListItems.PriceMinor })
    .from(PriceListItems)
    .innerJoin(ProductVariants, and(eq(ProductVariants.Id, PriceListItems.VariantId), eq(ProductVariants.TenantId, Store.TenantId), eq(ProductVariants.IsActive, true), eq(ProductVariants.IsDeleted, false)))
    .where(and(eq(PriceListItems.TenantId, Store.TenantId), eq(PriceListItems.PriceListId, Store.PriceListId), inArray(PriceListItems.VariantId, Ids)))
  const Price = new Map(Rows.map((R) => [R.VariantId, R.PriceMinor]))
  const Missing = Ids.filter((Id) => !Price.has(Id))
  if (Missing.length > 0) throw new AppError("CART_INVALID", 409, { Lines: Missing.map((VariantId) => ({ VariantId, Reason: "NOT_SOLD_IN_STORE" })) })
  return { Currency: Store.Currency, Lines: Lines.map((L) => ({ ...L, UnitPriceMinor: Price.get(L.VariantId)! })) }
}
```

`ResolveStore` runs in the first middleware and its result is cached per host for 60 s; every later query uses `Store.TenantId`. The non-null assertion is safe because missing prices threw before.

Other stacks: Shopify Markets and similar platforms use the same model (a price list per market); never a currency multiplier in the template.

## Verify

- [ ] `[M]` An unknown host returns 404 and no tenant data.
- [ ] `[M]` A USD order's amounts, refunds and invoice are all in USD and its payment was created in USD.
- [ ] `[S]` A fixed EGP coupon is rejected on the USD store.
- [ ] `[S]` Changing the exchange rate changes no price until a run is approved.
- [ ] `[A]` Consolidated sales in EGP use each order's stored rate, not today's.

## Pitfalls

- **Converting the EGP price at request time** → prices flicker with the rate, charged amount differs from the displayed one → price list rows.
- **Store or tenant id taken from the query string** → cross-store and cross-tenant reads → resolve from the host.
- **Summing EGP and USD orders in one report column** → meaningless totals → per currency or stored functional amounts.
- **Fixed-amount coupons without a currency** → 100 off becomes 100 dollars → amount plus currency.

## Related

`backend/data/money.md` · `domains/accounting/multi-currency.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/saas/white-label.md` · `backend/auth/scoped-access.md`
