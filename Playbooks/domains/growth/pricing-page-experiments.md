# Pricing page experiments

- **Situation:** "test 299 vs 349 EGP for the Pro plan", annual plan selected by default or not, three plans vs four, plan names and feature lists, a "most popular" badge, "the customer saw a lower price on his phone", "the price on the page was not what we charged", what happens to customers who got the cheaper price when the test ends.
- **Skip when:** the layout or copy test changes no price or package (a plain test, `domains/growth/experiments-ab-tests.md`), or prices are negotiated per customer by sales (`domains/crm/quotes-approvals.md`). Plan storage and price versions: `domains/billing/subscriptions.md` and `domains/saas/plans-limits.md`.
- **Decision:** each variant is a price book (a set of `PlanPrices` ids), assigned by the same hash as any experiment, bound to the account at signup and to a short-lived `PriceQuotes` row at checkout; the server charges only a price id that the subject's variant offers (`409 PRICE_NOT_OFFERED` otherwise) and copies it onto the subscription, so a customer keeps the price they bought at when the test ends until an announced change. Presentation tests come before price-point tests; a price-point test needs the owner's and the lawyer's sign-off and is judged on revenue per exposed visitor from billing tables, with refunds and early cancellations as guardrails. Variants, windows and codes are defaults when the project has none; the owner's pricing and the lawyer's reading of consumer rules win. Charging only what was shown and money in integer minor units are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Presentation tests on the pricing page (layout, default billing period, badges) with no price change |
| Standard | Price-point or package tests with checkout, subscriptions and renewals |
| Advanced | Several countries and currencies, sales-assisted plans, tests on upgrade paths inside the app |

## Rules

### Minimum — always, never cut

- Assignment, exposure logging, SRM and sample size follow `domains/growth/experiments-ab-tests.md`; the anonymous id is the unit before signup, and the tenant once it exists.
- The price shown comes from the same server path that charges (`PlanPrices` in integer minor units, `backend/data/money.md`); the page never hard-codes variant prices in the HTML template.
- Checkout validates the submitted `PlanPriceId` against the subject's offered set; anything else → `409 PRICE_NOT_OFFERED`. The client never sends an amount.
- The subscription copies `PriceMinor`, `Currency` and `PlanPriceId` at subscribe time (`domains/billing/subscriptions.md`), so renewals keep the bought price whatever the experiment does later.
- Crawlers and bots get the control variant and are not exposed; structured data and cached SEO pages show control prices only.
- Cached pricing pages vary by variant (rewrite to a variant path or a cache key that includes it, `frontend/landing-pages.md`); a CDN never serves one variant's prices to everyone.

### Standard — adds

- At signup the assignment is stored on the tenant (`PricingVariant`, from the exposure of the visitor's anonymous id); after that, every device and every later visit shows that variant's prices.
- Checkout creates a `PriceQuotes(TenantId, PlanPriceId, ExpiresAt)` row (default 30 minutes) from the offered set; payment consumes it once; an experiment stopped meanwhile does not change an open quote.
- Primary metric: revenue per exposed visitor within 30 days (paid invoices minus refunds, from billing tables); guardrails: refunds and cancellations within 30 days, support tickets about price. Conversion rate alone is never the metric of a price test.
- Price-point tests run within one currency and market; a country with its own price book is its own test.
- Coupons apply to the variant's price under the normal coupon rules (`domains/billing/coupons.md`); a variant can set `CouponsAllowed = false` to keep the comparison clean.
- Ending a test: the winning price book becomes the default for new signups; existing customers keep their copied price; any increase for them is an announced change with notice per the owner's and lawyer's rules.
- Price-point tests are written up before start (owner approval, lawyer's note on consumer rules, kept with the experiment) and limited to new visitors; existing customers never see a different price for their own plan.

### Advanced — adds

- In-app upgrade offers use the tenant's stored variant; the upgrade price comes from the same price book.
- Sales-assisted plans ("contact us") are excluded from the test and never shown a variant price.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor sees variant B (cheaper) on the phone, signs up on the laptop, which was assigned A | The account is bound to the laptop's variant; support may grant the B price on request, logged with the experiment key |
| Client posts the B `PlanPriceId` while the tenant is bound to A | `409 PRICE_NOT_OFFERED`; nothing charged |
| Experiment stopped while a customer is on the payment page | The open `PriceQuotes` row is honoured until it expires; a new checkout uses the new default |
| B customer renews six months after the test ended | Renews at the copied B price until an announced change |
| Googlebot fetches `/pricing` | Control prices, no exposure; structured data matches the control page |
| Coupon of 20% used on the cheaper variant | Applied by coupon rules, unless the variant disallows coupons (the coupon flow then answers with its own `COUPON_UNAVAILABLE`) |
| B converts 12% better but its revenue per visitor is lower | B does not win: the primary metric is revenue per exposed visitor |
| Quote id from another tenant submitted at checkout | `404 QUOTE_NOT_FOUND`, the same as a missing id; quotes are read with the session's tenant |
| Data at 100×: 200,000 pricing-page visitors a month | Assignment is a hash, exposure one insert per anonymous id, quotes expire and are purged daily; analysis is a nightly job over invoices joined to exposures |
| Twice / parallel: "Subscribe" clicked twice | The quote is consumed by one conditional update; the second request gets `409 QUOTE_USED` and the idempotent subscription returns the first result |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function OfferedPrices(Tx: TTx, TenantId: string, AnonymousId: string | null) {
  const [Tenant] = await Tx.select({ Variant: Tenants.PricingVariant }).from(Tenants).where(eq(Tenants.Id, TenantId))
  const Experiment = await ActivePricingExperiment(Tx)
  const Variant = Tenant?.Variant ?? (Experiment && AnonymousId ? Assign(Experiment, AnonymousId) : null) ?? "Control"
  return { Variant, PlanPriceIds: PriceBooks[Variant] ?? PriceBooks.Control }
}

export async function CreateQuote(TenantId: string, AnonymousId: string | null, PlanPriceId: string, Now: Date) {
  return Db.transaction(async (Tx) => {
    const Offer = await OfferedPrices(Tx, TenantId, AnonymousId)
    if (!Offer.PlanPriceIds.includes(PlanPriceId)) throw new AppError("PRICE_NOT_OFFERED", 409)
    await Tx.update(Tenants).set({ PricingVariant: sql`COALESCE(${Tenants.PricingVariant}, ${Offer.Variant})` }).where(eq(Tenants.Id, TenantId))
    const [Quote] = await Tx.insert(PriceQuotes).values({ TenantId, PlanPriceId, Variant: Offer.Variant, ExpiresAt: new Date(Now.getTime() + 30 * 60_000) })
      .returning({ Id: PriceQuotes.Id })
    return Quote
  })
}

export async function ConsumeQuote(Tx: TTx, TenantId: string, QuoteId: string, Now: Date) {
  const [Quote] = await Tx.update(PriceQuotes).set({ UsedAt: Now })
    .where(and(eq(PriceQuotes.TenantId, TenantId), eq(PriceQuotes.Id, QuoteId), isNull(PriceQuotes.UsedAt), gt(PriceQuotes.ExpiresAt, Now)))
    .returning({ PlanPriceId: PriceQuotes.PlanPriceId })
  if (Quote) return LoadPlanPrice(Tx, Quote.PlanPriceId)
  const [Existing] = await Tx.select({ UsedAt: PriceQuotes.UsedAt }).from(PriceQuotes).where(and(eq(PriceQuotes.TenantId, TenantId), eq(PriceQuotes.Id, QuoteId)))
  if (!Existing) throw new AppError("QUOTE_NOT_FOUND", 404)
  throw new AppError(Existing.UsedAt ? "QUOTE_USED" : "QUOTE_EXPIRED", 409)
}
```

`PriceBooks` maps each variant to its `PlanPrices` ids (one per plan and billing period); `LoadPlanPrice` returns `PriceMinor` and `Currency`, which the subscription copies. `Assign` is the function of `domains/growth/experiments-ab-tests.md`; the exposure is logged where the pricing page renders the variant, not here. `Tenants` is the root table, so its own id is the tenant filter. The losing parallel `ConsumeQuote` waits on the winner's row lock, then matches no row and re-reads `UsedAt`, so it answers `QUOTE_USED`, never `QUOTE_EXPIRED`.

## Verify

- [ ] `[M]` A checkout with a price id outside the tenant's variant returns `409 PRICE_NOT_OFFERED`.
- [ ] `[M]` The amount charged equals the `PlanPrices` row shown on the page for that variant.
- [ ] `[M]` A request with a bot user agent sees control prices and creates no exposure.
- [ ] `[S]` After the test ends, a B subscriber's renewal invoice uses the B price.
- [ ] `[S]` A logged-in tenant sees the same variant on every device.
- [ ] `[S]` The result page reports revenue per exposed visitor from invoices minus refunds.
- [ ] `[A]` An in-app upgrade offer uses the tenant's stored variant.

## Pitfalls

- **Variant prices only in the frontend** → the page shows 299 and checkout charges 349 → one server price path and offered-set validation.
- **Judging a price test on conversion rate** → the cheaper price always "wins" and revenue drops → revenue per exposed visitor.
- **Moving B customers to the winning price at the end** → surprise increases and complaints → keep the copied price until an announced change.
- **Caching the pricing page without the variant** → everyone sees whichever variant was cached first, SRM → variant in the cache key.

## Related

`domains/growth/experiments-ab-tests.md` · `domains/billing/subscriptions.md` · `domains/saas/plans-limits.md` · `domains/billing/coupons.md` · `domains/commerce/sale-price-display.md` · `frontend/landing-pages.md` · `backend/data/money.md`
