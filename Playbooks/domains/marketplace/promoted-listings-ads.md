# Promoted listings and vendor ads

- **Situation:** vendors pay to promote their listings inside the marketplace ("اعلانات ممولة", sponsored products): campaigns with a bid per click and a daily budget, prepaid ad balance, the price per click, budget overspent, "a competitor keeps clicking my ads", the vendor's own staff clicking, free ad credits, monthly ad-spend invoice with VAT, refunding unused balance.
- **Skip when:** no paid placement; or the marketplace sells fixed banner slots by the week (that is an order of a digital product, `domains/commerce/digital-products.md`). Ranking, labelled slots and the impression id are `domains/marketplace/search-ranking.md`; this file is the money side behind them.
- **Decision:** a click is charged once, by the impression's stored price, in one transaction that claims the server-issued impression (`ClickedAt IS NULL`, not expired), adds the price to the campaign's day row only while it stays within the daily budget, and takes it from the vendor's prepaid `AdWallets` balance only while it stays ≥ 0, with an `AdWalletEntries` row per charge; clicks that are invalid (vendor's own or linked users, repeats, bots) are recorded but never charged. Ad money is a wallet ledger of its own, never netted silently from sales earnings; VAT on ad spend comes from the dated tax table at the tax point the accountant sets. Bids, caps and codes are defaults when the project has none; the single-charge claim, the budget and balance guards, and labelling are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cost per click, prepaid wallet, daily budget, labelled slots |
| Standard | Second-price pricing, invalid-click filtering and credits, promo credits, monthly invoices with VAT, unused balance refund |
| Advanced | High-volume budget pacing, cost per impression, keyword targeting, sales attribution reports |

## Rules

### Minimum — always, never cut

- `AdCampaigns(Id, TenantId, VendorId, Status, BidMinor, DailyBudgetMinor, StartsOn, EndsOn)` with `CHECK ("DailyBudgetMinor" >= "BidMinor" AND "BidMinor" > 0)`; `AdSpendDays(TenantId, CampaignId, Day, SpentMinor)` keyed by the Cairo day; `AdWallets(TenantId, VendorId, BalanceMinor)` with `CHECK ("BalanceMinor" >= 0)` and append-only `AdWalletEntries(Kind, ReferenceId, AmountMinor)` unique `(TenantId, Kind, ReferenceId)` (`domains/fintech/wallets.md`).
- Only eligible listings are promoted (live, approved, in stock, vendor active) and every promoted result carries the "Sponsored" / "اعلان" label (`domains/marketplace/search-ranking.md`); paying never changes organic order.
- The click price is decided when the impression is served and stored on it (`PriceMinor ≤ BidMinor`); the click endpoint never takes a price, campaign or vendor from the request, only the impression id.
- Charge transaction: claim the impression (`UPDATE … SET "ClickedAt" = now() WHERE "ClickedAt" IS NULL AND "ExpiresAt" > now() AND "ViewerKey" = $viewer`), then in a savepoint the day row (`SpentMinor + price <= DailyBudgetMinor`) and the wallet (`BalanceMinor >= price`); if either guard fails, the click stays recorded and uncharged.
- Vendors see only their own campaigns, spend and invoices (`VendorId` from the session, with `TenantId`); another vendor's campaign id → `404 CAMPAIGN_NOT_FOUND`. Bids and budgets parsed with `ToMinor`, bounded (bid ≤ 1,000.00, daily budget ≤ 1,000,000.00 by default) → else `400 VALIDATION_FAILED`.
- Wallet top-ups go through checkout and a verified payment webhook; a top-up is an entry, never an edit of `BalanceMinor`.

### Standard — adds

- Pricing: eligible campaigns are ranked by `BidMinor × QualityScore`; the winner of a slot pays the smallest amount that would still have beaten the next one, plus 0.01, never above its own bid (generalised second price). Quality score and reserve price are versioned config.
- Invalid clicks, never charged: viewer is a user of the advertising vendor or linked to it (`IsLinkedParty`, `security/promo-coupon-abuse.md`), a second click by the same viewer on the same campaign within 24 h, a viewer above 20 sponsored clicks an hour, or a known bot signal (`security/scraping-bot-abuse.md`). Later detection (a click farm found in the nightly review) credits the vendor with `AdWalletEntries` `Kind = 'InvalidClickCredit'` per click, idempotent by the click id.
- Campaign pauses itself (`Status = 'OutOfBalance'`) when the wallet cannot pay its bid, and resumes on top-up; the serving query also filters by balance and today's spend, so an exhausted campaign stops showing on the next query.
- Promo ad credits granted by the platform are a separate bucket (`PromoBalanceMinor`), spent first, never refundable or invoiced as a sale; confirm their tax treatment with the owner's accountant.
- Monthly ad invoice per vendor: net spend (paid bucket, minus invalid-click credits), VAT at the rate of the dated `TaxRates` row valid on the tax point (`domains/billing/vat-egypt.md`), and the tax point itself (`Usage` monthly or `TopUp`) a dated tenant setting from the accountant; issued once per `(VendorId, Month)` with a `NextNumber` taken last, then submitted as an e-invoice (`domains/accounting/e-invoice-egypt.md`).
- Unused paid balance is refundable on request or account closure, to the original payment method, minus nothing the vendor was not told about; a refund is a negative entry and a `CreateRefund` (`domains/billing/refunds.md`).
- If the owner lets vendors pay ads from earnings, it is a transfer: one `AdTopUp` entry in the vendor ledger (`domains/marketplace/vendor-payouts.md`, negative, from `AvailableBalance` only) and one top-up entry in the ad wallet, in one transaction; never a deduction at payout time.

### Advanced — adds

- Pacing for hot vendors: at the start of each Cairo day the day's budget is reserved from the wallet into the day row (one move), clicks charge only the day row, and the unspent reserve returns at day end; the wallet row is no longer touched per click.
- Cost per thousand impressions for banners, charged per 1,000 served impressions from a counter, by the same guarded rules.
- Attribution: sales within 7 days of a click on the same listing are reported as ad-attributed; reporting only, never a charge.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same impression id clicked twice (double tap, retry) | First claims it; the second matches no row and is not charged; redirect works for both |
| Invented or 31-minute-old impression id | No row claimed, no charge; `404` per `search-ranking.md` |
| Daily budget 100.00, spent 99.50, next click priced 0.80 | Day guard fails; click recorded uncharged; campaign stops serving for today |
| Wallet 0.30, click priced 0.80 | Wallet guard fails in the savepoint; no charge; campaign `OutOfBalance` |
| The vendor's own staff account clicks its ad | Recorded with reason `OwnVendor`; never charged |
| Competitor clicks the same campaign 40 times from one account | First click charged once, the rest within 24 h free; account flagged after the hourly cap |
| Click farm found next morning for 300 charged clicks | 300 `InvalidClickCredit` entries, one per click id; re-running the job adds none |
| VAT rate changes on the 1st of a month | Invoice for the previous month uses the row valid on its tax point; the stored rate on issued invoices never changes |
| Vendor A requests vendor B's campaign or invoice | `404 CAMPAIGN_NOT_FOUND` / `404 INVOICE_NOT_FOUND` |
| Data at 100×: 20M impressions and 400k clicks a day | Impressions partitioned by day and purged after 30 days except clicked ones; claim by primary key; day rows one per campaign; serving filters on `(TenantId, Status) WHERE "Status" = 'Active'` with balance and spend joined by key; per-vendor wallet contention removed by Advanced pacing |
| Twice / parallel: two clicks on two impressions of one campaign when the budget has room for one | Both lock the same day row in turn; the guard lets one through; the other is uncharged |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ChargeClick(TenantId: string, ImpressionId: string, ViewerKey: string, Today: string) {
  return db.transaction(async (Tx) => {
    const [Imp] = await Tx.update(AdImpressions).set({ ClickedAt: sql`now()` })
      .where(and(eq(AdImpressions.TenantId, TenantId), eq(AdImpressions.Id, ImpressionId), isNull(AdImpressions.ClickedAt),
        gt(AdImpressions.ExpiresAt, sql`now()`), eq(AdImpressions.ViewerKey, ViewerKey)))
      .returning()
    if (!Imp) return null
    if (await IsInvalidClick(Tx, TenantId, Imp)) return { Charged: false }
    const Price = Imp.PriceMinor
    const Charged = await Tx.transaction(async (Sp) => {
      const [Day] = await Sp.insert(AdSpendDays).values({ TenantId, CampaignId: Imp.CampaignId, Day: Today, SpentMinor: Price })
        .onConflictDoUpdate({
          target: [AdSpendDays.TenantId, AdSpendDays.CampaignId, AdSpendDays.Day],
          set: { SpentMinor: sql`${AdSpendDays.SpentMinor} + ${Price}` },
          setWhere: sql`${AdSpendDays.SpentMinor} + ${Price} <= (SELECT C."DailyBudgetMinor" FROM "AdCampaigns" C WHERE C."TenantId" = ${TenantId} AND C."Id" = ${Imp.CampaignId})`,
        }).returning({ SpentMinor: AdSpendDays.SpentMinor })
      const [Wallet] = Day ? await Sp.update(AdWallets).set({ BalanceMinor: sql`${AdWallets.BalanceMinor} - ${Price}` })
        .where(and(eq(AdWallets.TenantId, TenantId), eq(AdWallets.VendorId, Imp.VendorId), gte(AdWallets.BalanceMinor, Price)))
        .returning({ BalanceMinor: AdWallets.BalanceMinor }) : []
      if (!Day || !Wallet) {
        Sp.rollback()
      }
      await Sp.insert(AdWalletEntries).values({ TenantId, VendorId: Imp.VendorId, Kind: "Click", ReferenceId: Imp.Id, AmountMinor: -Price })
      await Sp.update(AdImpressions).set({ Charged: true }).where(and(eq(AdImpressions.TenantId, TenantId), eq(AdImpressions.Id, Imp.Id)))
      return true
    }).catch((E) => { if (E instanceof TransactionRollbackError) return false; throw E })
    if (!Charged) await Enqueue(Tx, TenantId, "Ads.CheckCampaignFunds", { CampaignId: Imp.CampaignId })
    return { Charged }
  })
}
```

`Sp` is a savepoint (Drizzle nested transaction): rolling it back keeps the claimed impression, so a failed budget or balance check can never be retried into a charge. `IsInvalidClick` applies the Standard rules and stores the reason on the impression. `Today` is the Cairo date. The promo bucket is left out for brevity: it is spent first by the same guarded update on `PromoBalanceMinor`.

Other stacks: the same claim plus two guarded relative updates; a savepoint or a second statement that marks the click uncharged.

## Verify

- [ ] `[M]` 100 parallel clicks on one impression charge exactly once.
- [ ] `[M]` `SUM(SpentMinor)` per campaign day never exceeds its daily budget; `BalanceMinor` never goes below 0.
- [ ] `[M]` Wallet balance equals the sum of its entries for every vendor.
- [ ] `[S]` A click by a user of the advertising vendor is recorded and not charged.
- [ ] `[S]` Re-running the invalid-click credit job adds no entries.
- [ ] `[A]` With pacing on, a click does not lock the vendor's wallet row.

## Pitfalls

- **Price sent by the client on the click** → vendors' rivals or bots set any price → price stored on the server-issued impression.
- **Spend checked against the budget in a read, then incremented** → budgets overspent under bursts → the guard in the upsert.
- **Ad spend silently deducted from payouts** → vendor statements don't reconcile and VAT is lost → a separate wallet with entries and its own invoice.

## Related

`domains/marketplace/search-ranking.md` · `domains/fintech/wallets.md` · `domains/marketplace/vendor-payouts.md` · `domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md` · `domains/billing/refunds.md` · `security/scraping-bot-abuse.md` · `security/promo-coupon-abuse.md` · `backend/data/ids-and-numbers.md`
