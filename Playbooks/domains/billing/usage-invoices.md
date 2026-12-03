# Invoicing metered usage

- **Situation:** turning a month of usage into invoice lines: "first 1,000 messages free then 0.20 each", tiers, prices below one piaster per unit ("0.355 جنيه للرسالة"), a minimum monthly commitment, overage billed with next month's subscription fee, "estimated bill so far", "the usage invoice is wrong, fix it".
- **Skip when:** recording and aggregating usage events, late events and period close (`domains/saas/usage-metering.md`, which this file starts from); flat plans with count limits only (`domains/saas/plans-limits.md`); a billing provider (Stripe Billing, Orb, Lago) rates and invoices usage itself.
- **Decision:** a usage line is rated once, from the frozen total of a closed period (`UsageTotals` after close), by one pure function using the price version recorded on the line (included units, then graduated or volume tiers, unit prices as integer piasters per `PerUnits` units, as in the `MeterPrices` rows of `domains/saas/usage-alerts-overages.md`), rounded once per line half-up, and added to that period's invoice under a unique `(TenantId, InvoiceId, Meter)`; after the invoice is issued a correction is a credit note or a next-period adjustment, never a re-rating of the issued invoice. Tier shapes, rounding and codes are defaults when the project has none; the owner's price list wins, while integer arithmetic, rating only closed totals and immutability of issued invoices are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One meter, one unit price, included units per plan |
| Standard | Tiers, sub-piaster prices, minimum commitments, overage on the subscription invoice, estimates |
| Advanced | Many meters, prepaid credits drawn first, annual commitments, enterprise rate cards per tenant |

## Rules

### Minimum — always, never cut

- Rate only a closed `UsagePeriods` row; the quantity comes from `UsageTotals` on the server, never from a request.
- The line stores `Meter`, `PeriodStart`, `PeriodEnd`, `Quantity`, `IncludedQuantity`, `BillableQuantity`, `PriceVersionId`, `Breakdown` (units and price per tier) and `AmountMinor`, so the amount can be reproduced later.
- Prices are `UnitPriceMinor` per `PerUnits` units (`3550` piasters per 100 messages), one `PerUnits` per price version; the line multiplies first, sums tiers, then divides once by `PerUnits`, half-up (`backend/data/money.md`). Never `Quantity * 0.355`.
- Unique `(TenantId, InvoiceId, Meter)` on usage lines: a rerun adds nothing.
- VAT per line by `domains/billing/vat-egypt.md`; the usage line is a normal net line.
- Issued invoices are immutable (`domains/billing/vat-egypt.md`): over-billing is corrected by a credit note against the line (`domains/accounting/credit-notes.md`), under-billing by an adjustment line on the next invoice.

### Standard — adds

- Tiers extend the `MeterPrices` row (`TierMode`, `Tiers` with `UpTo` and `UnitPriceMinor`); the mode is named per price version: `Graduated` (each tier's units at that tier's price) or `Volume` (every billable unit at the price of the tier the total reaches). Tier bounds count billable units after the included ones.
- The price version is the one in force at period start (`domains/saas/usage-metering.md`); a mid-period price change applies from the next period unless the owner says otherwise.
- Minimum commitment: a separate line `max(0, Commitment − usage amount)` labelled as such, never hidden inside the usage line.
- Arrears and advance on one invoice: next period's fee (in advance) and this period's usage (in arrears) are separate lines, each with its own period dates.
- Spend caps, overage alerts and interim invoices are `domains/saas/usage-alerts-overages.md`; this file only rates what was admitted, and the final invoice subtracts units already billed on interim invoices.
- The estimate screen rates live `UsageTotals` with the same function, labelled "estimate, updated N minutes ago", and is never stored as an invoice.
- Zero usage: the line is shown with 0.00 or omitted per the owner; an invoice whose total is zero is issued but never charged.
- Rated amounts above 15 digits are refused (`409 USAGE_AMOUNT_OUT_OF_RANGE`) and alerted: a runaway meter is a bug to look at, not a bill to send.

### Advanced — adds

- Prepaid credits are consumed before overage is rated (`domains/billing/prepaid-credits.md`); the line shows credits used and units billed.
- Enterprise rate cards per tenant are price versions with a `TenantId`, chosen before the plan's version.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10,000 included, 10,000 used | Billable 0, line amount 0.00 |
| 10,000 included, 10,001 used | Billable 1, priced at the first tier |
| 1,000 included, then 9,000 at 0.20 and above at 0.15 (graduated), 12,500 used | 9,000 × 0.20 + 2,500 × 0.15 = 2,175.00 EGP |
| Same tiers in volume mode, 12,500 used | All 11,500 billable units at 0.15 = 1,725.00 EGP |
| 12,345 SMS at 0.355 EGP (`UnitPriceMinor = 35500` per 1,000) | 4,382.475 EGP → 4,382.48 after one half-up rounding on the line |
| Late events after the invoice was issued | Counted in the next open period with `LateFromPeriod` (`usage-metering.md`); the issued invoice is untouched |
| Tenant disputes 2,000 messages as duplicates | Credit note for those units at the line's own price; the original line stays |
| Meter bug reports 10^16 units on the 0.15 tier | `409 USAGE_AMOUNT_OUT_OF_RANGE`, invoice held as draft, alert; no charge |
| Tenant opens another tenant's usage invoice or estimate | `404 INVOICE_NOT_FOUND`; the estimate endpoint uses the caller's `TenantId` only |
| Old invoices with usage lines lacking `PriceVersionId` | Left as issued; new lines always carry it; reports treat old ones as "version unknown" |
| Data at 100×: 50k tenants × 5 meters rated at month close | Batches of 500 invoices: one `UsageTotals` read per batch with `inArray`, rated in memory, one `AddUsageLines` multi-row insert per batch; no query per meter |
| Twice / parallel: the rating job runs twice for one period | Unique `(TenantId, InvoiceId, Meter)` with `ON CONFLICT DO NOTHING`: one line per meter |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TTier = { UpTo: bigint | null; UnitPriceMinor: bigint }
const MaxMinor = 999_999_999_999_999n

export function RateUsage(Quantity: bigint, Included: bigint, Tiers: TTier[], Mode: "Graduated" | "Volume", PerUnits: bigint) {
  if (Quantity < 0n || Included < 0n || PerUnits < 1n || Tiers.length === 0) throw new AppError("USAGE_RATING_INVALID", 400)
  const Billable = Quantity > Included ? Quantity - Included : 0n
  const Breakdown: { Units: bigint; UnitPriceMinor: bigint }[] = []
  if (Mode === "Volume") {
    const Tier = Tiers.find((T) => T.UpTo === null || Billable <= T.UpTo) ?? Tiers[Tiers.length - 1]
    Breakdown.push({ Units: Billable, UnitPriceMinor: Tier.UnitPriceMinor })
  } else {
    let From = 0n
    for (const T of Tiers) {
      if (Billable <= From) break
      const To = T.UpTo === null || Billable < T.UpTo ? Billable : T.UpTo
      Breakdown.push({ Units: To - From, UnitPriceMinor: T.UnitPriceMinor })
      From = To
    }
  }
  const Numerator = Breakdown.reduce((S, B) => S + B.Units * B.UnitPriceMinor, 0n)
  const AmountMinor = (Numerator + PerUnits / 2n) / PerUnits
  if (AmountMinor > MaxMinor) throw new AppError("USAGE_AMOUNT_OUT_OF_RANGE", 409)
  return { BillableQuantity: Billable, AmountMinor, Breakdown }
}

export type TUsageItem = { InvoiceId: string; Meter: string; PeriodStart: string; PeriodEnd: string; Quantity: bigint; Version: TPriceVersion }

export async function AddUsageLines(Tx: TTx, TenantId: string, Items: TUsageItem[]) {
  if (Items.length === 0) return
  await Tx.insert(UsageInvoiceLines).values(Items.map(({ InvoiceId, Meter, PeriodStart, PeriodEnd, Quantity, Version }) => {
    const Rated = RateUsage(Quantity, Version.IncludedUnits, Version.Tiers, Version.TierMode, Version.PerUnits)
    return {
      TenantId, InvoiceId, Meter, PeriodStart, PeriodEnd, Quantity, IncludedQuantity: Version.IncludedUnits, BillableQuantity: Rated.BillableQuantity,
      PriceVersionId: Version.Id, Breakdown: Rated.Breakdown.map((B) => ({ Units: String(B.Units), UnitPriceMinor: String(B.UnitPriceMinor) })),
      AmountMinor: Rated.AmountMinor,
    }
  })).onConflictDoNothing({ target: [UsageInvoiceLines.TenantId, UsageInvoiceLines.InvoiceId, UsageInvoiceLines.Meter] })
}
```

`TPriceVersion` is the `MeterPrices` row of `domains/saas/usage-alerts-overages.md` (`IncludedUnits`, `UnitPriceMinor`, `PerUnits`, `TierMode`, `Tiers`); a flat price is one open tier (`UpTo` null) at `UnitPriceMinor`. Tiers are sorted by `UpTo` with `null` last, validated when the price version is saved. JS `bigint` cannot overflow, so the range check runs before the value reaches a Postgres `bigint` column. `Breakdown` is `jsonb` with amounts as strings.

## Verify

- [ ] `[M]` 12,500 units on the graduated example rate to 217,500 piasters; 12,345 at 35,500 piasters per 1,000 rate to 438,248.
- [ ] `[M]` Rating the same period twice leaves one line per meter.
- [ ] `[S]` Volume mode on the same tiers gives 172,500 piasters.
- [ ] `[S]` A dispute produces a credit note; the issued invoice's lines are unchanged.
- [ ] `[S]` A meter reporting 10^16 units holds the invoice as draft and alerts.

## Pitfalls

- **Rating live events instead of the closed total** → the invoice changes when late events arrive → rate `UsageTotals` after close.
- **Rounding each tier, then summing** → piaster drift against the rate card → sum the numerators, divide by `PerUnits` once.
- **Price per unit as a decimal** → `0.355 * 12345` float error → integer piasters per `PerUnits`.
- **Re-rating an issued invoice after a fix** → numbers differ from what the tax authority holds → credit note or next-period adjustment.

## Related

`domains/saas/usage-metering.md` · `domains/saas/usage-alerts-overages.md` · `domains/billing/subscriptions.md` · `domains/billing/prepaid-credits.md` · `domains/billing/vat-egypt.md` · `domains/accounting/credit-notes.md` · `backend/data/money.md`
