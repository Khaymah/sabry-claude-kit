# Sale price display ("was / now")

- **Situation:** showing discounted prices on product cards and pages: a struck-through "was" price, "-30%" badges, "from 199 EGP" for products with variants, a sale countdown, member prices, price per kilo, "the card said 350 but the cart said 500", "the sale ended but Google and the listing still show the old price", "is the 'before' price real?".
- **Skip when:** how offers are evaluated (`domains/commerce/promotions-pricing-rules.md`), how prices are stored per branch or store (`domains/retail/branch-pricing.md`, `domains/commerce/multi-store-multi-currency.md`), or the cart screen (`frontend/cart-ui.md`).
- **Decision:** every displayed price comes from the same server pricing path as checkout (price in force plus the quantity-1 promotion result for this viewer's store and group), returned as integer minor units with a `ValidUntil` = the next scheduled price or promotion boundary; the "was" price is never typed by an admin but computed as the lowest price actually in force during the 30 days before the current reduction started, shown only when it is higher than the current price, and the percent badge is floored so it never overstates. The 30-day rule, minimum badge percent and member-price visibility are the owner's and lawyer's call; one pricing path, computed reference prices and caches that expire at `ValidUntil` are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A sale price per product with dates; card and page show both prices |
| Standard | Promotions, variants, member prices, listing and CDN caches, structured data, countdowns |
| Advanced | Several stores and currencies, price-history audits, unit prices for weighed and pack goods |

## Rules

### Minimum — always, never cut

- The storefront renders the server's price object `{ PriceMinor, CompareAtMinor, PercentOff, ValidUntil, Currency }`; it never computes a discount or a "was" price itself.
- `PriceMinor` is what checkout would charge one unit now for this viewer (VAT-inclusive for consumers, `domains/commerce/checkout-tax-shipping-totals.md`), computed by the checkout's own functions; a card price that checkout would not honour is a bug.
- `CompareAtMinor` = the lowest price in force during the 30 days before the current reduction's start, read from the dated price rows and applied promotion versions; `null` when it is not above `PriceMinor`. No free-typed "compare at" field (misleading price claims are regulated by the Egyptian Consumer Protection Law: confirm the exact reference-price rule with the owner's lawyer and keep the window as a tenant setting).
- `PercentOff = floor((CompareAt − Price) × 100 ÷ CompareAt)`, integers only; shown only when at least the owner's minimum (default 5).
- Price windows are evaluated at the server's `Now`; a "sale ends in" countdown shows `ValidUntil` converted to `Africa/Cairo`, and the server decides when it ends, never the browser clock.

### Standard — adds

- Every cache of a price (CDN page, listing API, search index, Redis) expires at `ValidUntil` or earlier: `Cache-Control: max-age` ≤ seconds to `ValidUntil`, search documents reindexed by a job at each boundary in batches of 1,000 (`backend/reliability/caching.md`).
- Product with variants: "from" uses the lowest `PriceMinor` among sellable (active, in-stock or backorderable) variants; the badge says "up to N%" with N the largest floored percent among them; a struck price appears only on a single selected variant.
- Quantity-based offers (buy 2 get 1, 3 for 100) appear as a label, never as a reduced unit price; the unit price stays what one unit costs.
- Member and group prices are shown only to signed-in members of that group (`domains/commerce/customer-groups.md`); others see the public price plus an optional teaser; a member price never leaks into a cached public page (cache key includes the group, or the price block is fetched per viewer).
- Structured data and feeds carry `price` and `priceValidUntil` from the same object (`domains/commerce/product-feeds-seo.md`).
- Weighed or pack goods show a unit price per kg or per 100 g computed from integers and labelled; the line price stays the source.

### Advanced — adds

- A price-history report per product (each row, its source and the promotion versions) answers "was the old price real?" for any date.
- Per-store currency: each store's prices and reference prices come from its own price list, never converted on display.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Regular 500.00 for 3 months, sale 350.00 today | Shows 350.00, was 500.00, -30% |
| Price raised to 700.00 two weeks ago, "sale" 500.00 today | Lowest in the 30 days before is 500.00 → `CompareAtMinor` null; no fake "was 700" |
| 299.99 was, 199.99 now | `PercentOff` = floor(10000 × 100 ÷ 29999) = 33, never "34%" |
| Sale ends 00:00 Cairo, page cached at 23:50 with max-age 3600 | Cache header was capped to 600 s; at 00:00 the page reloads with the regular price; checkout at 00:01 returns `409 PRICE_CHANGED` if the cart still showed the sale |
| Cheapest variant sold out | "From" uses the cheapest sellable variant; "up to" ignores the sold-out one |
| Buy 2 get 1 on a 120.00 shirt | Card shows 120.00 and a "2+1" label, never 80.00 |
| Signed-out visitor on a product with a VIP price | Public price only; the VIP amount is never in the HTML or the API response |
| Admin types a "was" price in the product form | No such field; the reference price is computed and shown read-only |
| Request asks for another tenant's or store's product price | `404`; store comes from the host, never a parameter |
| Data at 100×: 200,000 products, listing pages of 48 | Prices precomputed into the listing document with `ValidUntil`; the boundary job reindexes only products whose window starts or ends; no per-product price query on a listing request |
| Twice / parallel: two boundary jobs run at once | Advisory lock per tenant; the reindex is idempotent per `(ProductId, ValidUntil)`, so a second run changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TPricePoint = { From: Date; PriceMinor: bigint }

export function DisplayPrice(History: TPricePoint[], Now: Date, ReductionStart: Date | null, NextBoundary: Date | null, WindowDays = 30, MinPercent = 5) {
  const Sorted = [...History].filter((P) => P.From <= Now).sort((A, B) => A.From.getTime() - B.From.getTime())
  const Current = Sorted.at(-1)
  if (!Current) throw new AppError("PRICE_NOT_SET", 409)
  let CompareAtMinor: bigint | null = null
  if (ReductionStart) {
    const WindowStart = new Date(ReductionStart.getTime() - WindowDays * 86_400_000)
    const InForce = Sorted.filter((P, I) => P.From < ReductionStart && (Sorted[I + 1]?.From ?? Now) > WindowStart)
    const Lowest = InForce.reduce<bigint | null>((L, P) => (L === null || P.PriceMinor < L ? P.PriceMinor : L), null)
    if (Lowest !== null && Lowest > Current.PriceMinor) CompareAtMinor = Lowest
  }
  const Percent = CompareAtMinor ? Number(((CompareAtMinor - Current.PriceMinor) * 100n) / CompareAtMinor) : 0
  return {
    PriceMinor: String(Current.PriceMinor),
    CompareAtMinor: Percent >= MinPercent && CompareAtMinor ? String(CompareAtMinor) : null,
    PercentOff: Percent >= MinPercent ? Percent : null,
    ValidUntil: NextBoundary?.toISOString() ?? null,
  }
}

export const PriceCacheSeconds = (ValidUntil: Date | null, Now: Date, Max = 3600) =>
  ValidUntil ? Math.max(0, Math.min(Max, Math.floor((ValidUntil.getTime() - Now.getTime()) / 1000))) : Max
```

`History` is the product's effective price points for this store and group (dated price rows merged with the applied promotion versions, each as the per-unit result of the checkout evaluator), so a reduction from a promotion and one from a price row are judged the same way. The 30-day window is a tenant setting in days; amounts go out as strings when the API has no existing convention.

Other stacks: one pricing module shared by catalog and checkout; a template that subtracts a percent is the bug.

## Verify

- [ ] `[M]` For 100 random products the card price equals the checkout price for one unit.
- [ ] `[M]` A price raised then "discounted" back shows no "was" price.
- [ ] `[S]` At a sale's end the listing, page and search show the regular price within the cache bound.
- [ ] `[S]` A signed-out response never contains a group price.
- [ ] `[A]` The price-history report reproduces the "was" price shown on any past date.

## Pitfalls

- **Admin-typed compare-at price** → fake discounts and legal exposure → computed reference price.
- **Badge rounded half-up** → "-34%" on a 33.3% discount → floor.
- **Page cached for a day** → sale price shown after it ended, angry customers at checkout → cache bound by `ValidUntil`.
- **Separate display-price logic in the frontend** → card and cart disagree → one server pricing path.

## Related

`domains/commerce/promotions-pricing-rules.md` · `domains/retail/branch-pricing.md` · `domains/commerce/checkout-tax-shipping-totals.md` · `domains/commerce/customer-groups.md` · `domains/commerce/product-feeds-seo.md` · `backend/reliability/caching.md` · `frontend/cart-ui.md`
