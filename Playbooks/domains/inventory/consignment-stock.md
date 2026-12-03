# Consignment stock

- **Situation:** goods on consignment ("بضاعة امانة", "بيع بالعمولة"), a supplier leaves stock in our shop and is paid only for what sells, a monthly statement to the consignor, returning unsold consignment goods, our own goods placed at a dealer's shop and paid when the dealer sells them, "the stock value includes goods that aren't ours", a consigned item stolen or damaged.
- **Skip when:** we buy the goods outright (normal purchasing: `domains/inventory/purchase-orders-receiving.md`); a marketplace where sellers ship their own orders and we never hold the goods (`domains/marketplace/multi-vendor-orders.md`); drop-shipped lines (`domains/inventory/dropshipping.md`).
- **Decision:** consigned-in goods are stocked under their own variant flagged with `ConsignorId`, received and moved through the normal stock ledger at zero value (they are not our asset), and each sale of one writes, in the sale transaction, a `ConsignmentSales` row at the agreement's price in force on the sale date plus a journal entry debiting cost of sales and crediting the consignor's payable; the consignor is paid from a periodic statement that claims those rows once. Consigned-out goods stay our valued stock at a consignee location, moved there by transfer. Names, statement period and codes are defaults when the project has none; never mixing owned and consigned units in one valued stock row, and one liability per sold unit, are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two consignors, fixed cost per item, monthly statement by hand |
| Standard | Fixed-cost and commission agreements, returns, shrinkage rules, statements that create the supplier bill |
| Advanced | Consignment-out to dealers, dealer sales reports imported, aging of goods held by others |

## Rules

### Minimum — always, never cut

- A consigned item is its own variant with `ConsignorId` set (same name and barcode family, its own stock row). Owned and consigned units of the same product never share a `StockLevels` row, or the weighted average blends a zero cost with a real one (`domains/inventory/inventory-valuation.md`).
- `ConsignorId` cannot change while the variant has stock or open documents → `409 CONSIGNMENT_FLAG_LOCKED`.
- Receipts of consigned goods are `ReceiveAtCost` with `TotalCostMinor = 0`, `Reason = 'ConsignmentIn'`, referencing the consignment delivery note line; quantities stay exact, value stays 0, so the stock value report and the inventory account never include them.
- A sale of a consigned variant inserts `ConsignmentSales(TenantId, SaleLineId, ConsignorId, VariantId, Quantity, AmountMinor, SoldOn)` with unique `(TenantId, SaleLineId)` in the same transaction as the sale movement, and posts `CostOfSales` debit / `ConsignmentPayable` credit with the consignor as party through `PostDocument` (`domains/accounting/general-ledger.md`, `Purpose = 'ConsignmentCost'`).
- The agreement price is read from `ConsignmentPrices(TenantId, ConsignorId, VariantId, AmountMinor or CommissionBps, ValidFrom, ValidTo)` as of the sale's Cairo date (`backend/data/effective-dating.md`); no price in force → the sale is blocked with `409 CONSIGNMENT_PRICE_MISSING`, never posted at zero.
- Every query and update filters `TenantId`; a consignor sees only its own statement lines (supplier portal) and another consignor's id → `404`.

### Standard — adds

- Agreement kinds: `FixedCost` (we owe the agreed amount per unit) or `Commission` (we owe the line's net sales value minus `CommissionBps`, rounded half-up once per line, `backend/data/money.md`). VAT treatment of consignment sales and of the commission differs by contract; confirm with the owner's accountant and keep it in the agreement row.
- Customer return of a consigned item inserts a negative `ConsignmentSales` row referencing the original and posts the reversal; the item re-enters consigned stock at zero value.
- Statement: once per period per consignor, a job first inserts `ConsignmentStatements` with unique `(TenantId, ConsignorId, PeriodEnd)` and `ON CONFLICT DO NOTHING` (no row back → another run owns it, stop), then claims unsettled rows with `UPDATE "ConsignmentSales" SET "StatementId" = $s WHERE "TenantId" = $t AND "ConsignorId" = $c AND "StatementId" IS NULL AND "SoldOn" < $periodEnd RETURNING`, and creates one supplier bill whose lines debit `ConsignmentPayable` (`domains/accounting/accounts-payable.md`). A row is claimed once, so it is paid once.
- Unsold goods returned to the consignor leave with `Reason = 'ConsignmentReturn'` at zero value; no journal entry.
- Shrinkage of consigned stock found by a count: the agreement says who bears it; by default we do, so the shortfall posts like a sale to `InventoryShrinkage` / `ConsignmentPayable` and appears on the statement as "lost".
- The quantity report shows consigned stock in its own column ("امانة"); stock value excludes it.

### Advanced — adds

- Consignment-out: each dealer is a location (`Branches.Kind = 'Consignee'`); goods go there by transfer at cost and remain our inventory (`domains/inventory/transfers.md`). The dealer's sales report becomes our sales invoice issuing from that location at average cost; a periodic count at the dealer reconciles.
- Aging of goods at each dealer or from each consignor (`domains/inventory/dead-stock-aging.md`); unsold consigned-in goods past the agreement's return date are flagged for return.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Consigned perfume at agreed 300.00, sold for 450.00 | Sale revenue 45,000; `ConsignmentSales` 30,000; entry: Dr cost of sales 30,000 / Cr consignor 30,000; stock value unchanged (0) |
| Commission 20% on a line of 450.00 net | We owe 36,000; our margin on the line is 9,000 |
| Agreement price changes on the 15th; sale at 00:30 Cairo on the 15th | The new price applies (Cairo date, not UTC) |
| No agreement price in force for the sale date | `409 CONSIGNMENT_PRICE_MISSING`; the sale is not completed |
| Customer returns the item after the statement was paid | Negative row lands on the next statement and reduces what we owe |
| Owner tries to flag an owned variant with stock as consigned | `409 CONSIGNMENT_FLAG_LOCKED`; create a consigned variant and receive into it |
| Count finds 2 consigned units missing | Two rows marked lost on the next statement at the agreed price; no value change in stock |
| Consignor portal user asks for another consignor's statement id | `404` |
| Data at 100× (300 consignors, 2M consigned sale lines a year) | Statement claim uses index `(TenantId, ConsignorId, SoldOn) WHERE "StatementId" IS NULL` in batches of 5,000; sale-time insert is one row and one entry |
| Twice / parallel: statement job runs twice for the same consignor and period | Unique `(TenantId, ConsignorId, PeriodEnd)` on the statement: the second run inserts nothing and stops; rows claimed with `StatementId IS NULL` land on one statement; one bill |
| Twice / parallel: sale retried after a timeout | Unique `(TenantId, SaleLineId)` and the journal source key absorb the retry; owed once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordConsignedSale(Tx: Tx, Ctx: Ctx, L: { SaleLineId: string; VariantId: string; ConsignorId: string; Quantity: number; NetMinor: bigint; SoldOn: string }) {
  const [Price] = await Tx.select({ AmountMinor: ConsignmentPrices.AmountMinor, CommissionBps: ConsignmentPrices.CommissionBps }).from(ConsignmentPrices)
    .where(and(eq(ConsignmentPrices.TenantId, Ctx.TenantId), eq(ConsignmentPrices.ConsignorId, L.ConsignorId), eq(ConsignmentPrices.VariantId, L.VariantId),
      lte(ConsignmentPrices.ValidFrom, L.SoldOn), sql`(${ConsignmentPrices.ValidTo} IS NULL OR ${ConsignmentPrices.ValidTo} > ${L.SoldOn})`))
    .limit(1)
  if (!Price) throw new AppError("CONSIGNMENT_PRICE_MISSING", 409, { VariantId: L.VariantId })
  const Owed = Price.AmountMinor !== null
    ? Price.AmountMinor * BigInt(L.Quantity)
    : (L.NetMinor * BigInt(10_000 - (Price.CommissionBps ?? 0)) * 2n + 10_000n) / 20_000n
  const Inserted = await Tx.insert(ConsignmentSales).values({ TenantId: Ctx.TenantId, SaleLineId: L.SaleLineId, ConsignorId: L.ConsignorId, VariantId: L.VariantId, Quantity: L.Quantity, AmountMinor: Owed, SoldOn: L.SoldOn })
    .onConflictDoNothing().returning({ Id: ConsignmentSales.Id })
  if (Inserted.length === 0 || Owed === 0n) return
  const M = await MappedAccounts(Tx, Ctx.TenantId, ["CostOfSales", "ConsignmentPayable"])
  await PostDocument(Tx, Ctx.TenantId, { Type: "ConsignmentSale", Id: Inserted[0].Id, Purpose: "ConsignmentCost", Date: L.SoldOn }, [
    { AccountId: M.CostOfSales, DebitMinor: Owed, CreditMinor: 0n },
    { AccountId: M.ConsignmentPayable, DebitMinor: 0n, CreditMinor: Owed, PartyType: "Supplier", PartyId: L.ConsignorId },
  ])
}
```

Called inside the sale transaction right after the sale movement of the consigned variant (whose issue cost is 0). `ConsignmentPrices` rows are non-overlapping per `(TenantId, ConsignorId, VariantId)` by an exclusion constraint (needs `btree_gist`), so `limit(1)` is exact. The commission formula rounds half-up on a non-negative net; a return's negative row copies the original row's amount instead. `SoldOn` is the sale's `Africa/Cairo` date computed on the server. `MappedAccounts` reads `AccountMappings` by role with the tenant filter and throws `ACCOUNT_MAPPING_MISSING` (`domains/accounting/chart-of-accounts.md`).

Other stacks: SAP calls this special stock "K" (vendor consignment) with a withdrawal posting the liability; Odoo uses a consignment owner on quants. Both keep the goods out of the valued stock, as here.

## Verify

- [ ] `[M]` Receiving 100 consigned units leaves `SUM("ValueMinor")` and the inventory account unchanged.
- [ ] `[M]` Selling a consigned unit creates one `ConsignmentSales` row and one balanced entry; retrying the sale adds none.
- [ ] `[S]` Two statement runs in parallel bill each sold unit once.
- [ ] `[S]` A sale with no agreement price in force is refused.
- [ ] `[A]` Goods sent to a dealer stay in our stock value until the dealer's sales report is posted.

## Pitfalls

- **Consigned units received into the owned variant at zero cost** → the average cost of owned units drops and margins look inflated → separate variant.
- **Liability recognised only at the statement** → books understate what we owe all month → entry at the sale.
- **Statement built by summing sales without claiming rows** → a re-run pays the consignor twice → claim with `StatementId IS NULL`.
- **Agreement price read from today's row for an old sale** → wrong amounts after a price change → as of the sale date.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/accounting/general-ledger.md` · `domains/accounting/journal-entries.md` · `domains/accounting/accounts-payable.md` · `backend/data/effective-dating.md` · `domains/inventory/transfers.md` · `domains/inventory/stock-counts.md`
