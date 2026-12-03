# Tax-inclusive or tax-exclusive prices

- **Situation:** "الاسعار شاملة الضريبة ولا لأ", choosing whether a price list, store or plan is quoted with VAT inside or added on top, B2C shelf prices that must stay 99.00 while B2B customers want net prices, "the VAT rate changed, do we raise prices or eat it", switching a store from exclusive to inclusive, a coupon on an inclusive price, invoices off by a piastre against the price tag.
- **Skip when:** the VAT formulas, rates table, rounding and invoice immutability (`domains/billing/vat-egypt.md`); the order in which discounts, shipping and VAT combine in a cart (`domains/commerce/checkout-tax-shipping-totals.md`); the business is not VAT-registered.
- **Decision:** the tax mode is one setting per price list (`PricesIncludeVat`), every stored price is the number promised to the customer in that mode, and each line's VAT is extracted from (inclusive) or added to (exclusive) the line amount once, by the formulas of `vat-egypt.md`, with the mode copied onto the invoice; a mode switch or a rate change never rewrites prices in place: a reviewed job writes new dated price rows using the owner's chosen rule, "keep gross" or "keep net". Rounding and which rule applies are the owner's and accountant's; one mode per document, server-side computation and dated price rows are absolute. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One mode for the whole tenant, one VAT rate, prices edited by hand |
| Standard | B2C inclusive and B2B exclusive price lists, coupons, rate changes handled by a job |
| Advanced | Several stores or currencies with different modes, mixed rates and exemptions, e-invoice unit values |

## Rules

### Minimum — always, never cut

- `PricesIncludeVat boolean NOT NULL` lives on the price list (or plan price row), never per product and never in the request: a client field `PricesIncludeVat` or `VatMinor` is ignored.
- A document (cart, order, invoice, quote) has one mode, copied from its price list when it is created; every line on it uses that mode.
- Store the promised number: an inclusive price of 99.00 is stored as `9900` with the flag, never as a back-computed net with decimals.
- VAT per line on the line amount (`Unit × Quantity`, after line discounts), rounded once half-up (owner's rule wins); never per unit then multiplied, never re-rounded on the total.
- Rate from the dated `TaxRates` row (`domains/billing/vat-egypt.md`) in force at the document's tax date; the line stores `VatRateBps`.
- Price inputs follow `backend/data/money.md`: more decimals than the currency allows or more than 15 digits → `400 VALIDATION_FAILED`.

### Standard — adds

- Consumers see gross prices. Whether showing VAT-inclusive prices to consumers is mandatory is a legal point: keep it as a dated tenant setting confirmed by the owner's lawyer, default on.
- B2B lists may be exclusive; a B2B customer buying from an inclusive list gets an invoice with net, VAT and gross columns computed by extraction; the list does not change mode.
- Percentage coupons apply to the amount in the document's mode (inclusive: off the gross, VAT then extracted from the discounted gross); fixed-amount coupons are gross amounts on inclusive documents and net amounts on exclusive ones, stated on the coupon (`domains/billing/coupons.md`).
- Rate change: a job creates new price rows `EffectiveFrom` the rate's date; default rule "keep gross" for inclusive lists (shelf price unchanged, net shrinks) and "keep net" for exclusive lists (gross rises); the owner may pick the other per list. Subscriptions with a stored price follow `domains/billing/price-changes-grandfathering.md` when their gross changes.
- Mode switch of a price list is the same job: new rows with the chosen rule from a date; open drafts keep their mode, new documents use the new one.
- The invoice stores `PricesIncludeVat`, so a reprint or credit note uses the same formula (`domains/accounting/credit-notes.md`).

### Advanced — adds

- Mixed rates on one document (exempt 0%, standard 14%): extraction per line with each line's rate; a gross coupon is allocated to lines by amount first (`backend/data/money.md` allocation).
- E-invoice unit values are derived from the stored line for submission (the authority allows several decimals on unit prices; confirm with the accountant), never the other way round (`domains/accounting/e-invoice-egypt.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Inclusive 10.00 × 3 at 14% | Line gross 30.00, VAT 3.68, net 26.32; per-unit rounding (1.23 × 3 = 3.69) is not used |
| Exclusive 10.00 × 3 at 14% | Net 30.00, VAT 4.20, gross 34.20 |
| Inclusive 114.00 with a 10% coupon | Gross 102.60, VAT 12.60, net 90.00 |
| Rate moves from 14% to a hypothetical 15%, inclusive list, "keep gross" | Price stays 114.00; new row VAT 14.87, net 99.13 from the effective date |
| Same change, exclusive list, "keep net" | Net stays 100.00; gross becomes 115.00 from the effective date |
| Order placed 23:50 Cairo the night before the new rate | Tax date is the order's Cairo date: old rate; the line's `VatRateBps` keeps it |
| Client posts `PricesIncludeVat: false` to an inclusive checkout | Ignored; totals computed from the price list's mode |
| Old invoices with no mode flag | Backfilled from their price list's mode at issue, or flagged `Unknown` for the accountant; amounts never recomputed |
| Staff of tenant A edits tenant B's price list id | `404 PRICE_LIST_NOT_FOUND`; nothing written |
| Data at 100×: rate change over 200k price rows | Job reads 1,000 rows per transaction by keyset on `Id`, computes `RepriceForRate` in memory, writes one multi-row insert of new dated rows; reads use index `(TenantId, PriceListId, ProductId, EffectiveFrom DESC)` |
| Twice / parallel: the reprice job runs twice for the same date | Unique `(TenantId, PriceListId, ProductId, EffectiveFrom)` with `ON CONFLICT DO NOTHING`: the second run inserts nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function LineAmounts(UnitMinor: bigint, Quantity: bigint, RateBps: bigint, PricesIncludeVat: boolean) {
  const LineMinor = UnitMinor * Quantity
  if (!PricesIncludeVat) {
    const VatMinor = (LineMinor * RateBps + 5_000n) / 10_000n
    return { NetMinor: LineMinor, VatMinor, GrossMinor: LineMinor + VatMinor }
  }
  const VatMinor = (LineMinor * RateBps + (10_000n + RateBps) / 2n) / (10_000n + RateBps)
  return { NetMinor: LineMinor - VatMinor, VatMinor, GrossMinor: LineMinor }
}

export function RepriceForRate(PriceMinor: bigint, PricesIncludeVat: boolean, Rule: "KeepGross" | "KeepNet", OldBps: bigint, NewBps: bigint) {
  if (PricesIncludeVat && Rule === "KeepNet") {
    const Net = PriceMinor - LineAmounts(PriceMinor, 1n, OldBps, true).VatMinor
    return LineAmounts(Net, 1n, NewBps, false).GrossMinor
  }
  if (!PricesIncludeVat && Rule === "KeepGross") {
    const Gross = LineAmounts(PriceMinor, 1n, OldBps, false).GrossMinor
    return LineAmounts(Gross, 1n, NewBps, true).NetMinor
  }
  return PriceMinor
}
```

The job calls `RepriceForRate` per row in memory and inserts each batch's new rows in one statement with `EffectiveFrom` = the rate's date and `ON CONFLICT DO NOTHING`. "Keep net" on an inclusive list may give an odd gross (114.00 → 115.00 is clean, 99.00 → 99.87 is not); the owner reviews the job's preview before it commits.

## Verify

- [ ] `[M]` Inclusive 10.00 × 3 gives VAT 3.68; exclusive gives 4.20; the invoice stores the mode.
- [ ] `[M]` A client-sent mode or VAT amount does not change the computed total.
- [ ] `[S]` After a rate change, documents before the date keep the old rate and price; after it, the new row applies.
- [ ] `[S]` Running the reprice job twice creates one row per product and date.
- [ ] `[A]` A document mixing 0% and 14% lines extracts VAT per line and adds up exactly.

## Pitfalls

- **Storing `Price / 1.14` as the net** → floats and a shelf price that drifts by a piastre → store the promised number plus the mode.
- **Mode chosen per product** → one invoice mixes formulas → mode per price list and per document.
- **Updating prices in place on a rate change** → past orders and open quotes silently change → new dated rows.
- **Per-unit VAT multiplied by quantity** → totals differ from the line formula → round once per line.

## Related

`domains/billing/vat-egypt.md` · `domains/commerce/checkout-tax-shipping-totals.md` · `domains/commerce/sale-price-display.md` · `domains/billing/coupons.md` · `backend/data/money.md` · `backend/data/effective-dating.md`
