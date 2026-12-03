# Purchase bonus items

- **Situation:** the distributor's bonus (البونص): "10 + 1", "buy 20 get 3 free", bonus in another product, a cash discount on top (خصم), the bonus arrives later or not at all, the real unit cost after the bonus, profit reports that ignore the bonus, returning goods that came with a bonus, bonus units in a different batch or expiry.
- **Skip when:** suppliers never give free goods; price discounts only (they are a lower `UnitCostMinor` on the purchase line, `domains/inventory/purchase-orders-receiving.md`).
- **Decision:** a bonus is part of the purchase line: the line holds `PaidQuantity` and `BonusQuantity` of the same product, receiving posts one goods-receipt line per batch, and the line's net cost (paid units × unit price − discount) is spread over paid plus bonus units by quantity with `ReceiveAtCost`, so the average cost falls by the bonus and the books carry no free stock at zero (`domains/inventory/inventory-valuation.md`). A bonus in another product, VAT on free goods and the cost treatment itself follow the owner's accountant; the default here is cost spread by quantity, codes and names are defaults when the project has none, and integer piasters with exact allocation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Same-product bonus entered on the purchase invoice, cost spread over all units |
| Standard | Bonus offers per supplier as dated rows, short-delivered bonus tracked, bonus across batches, returns with bonus |
| Advanced | Bonus in another product, bonus earned on period volume (target bonus), supplier statements reconciling bonus |

## Rules

### Minimum — always, never cut

- `PurchaseOrderLines` (`domains/inventory/purchase-orders-receiving.md`) keep `OrderedQuantity` and `ReceivedQuantity` for paid units and add `OrderedBonus` and `ReceivedBonus`; receiving raises both counters in one guarded relative update (`ReceivedQuantity + $p <= OrderedQuantity × (10000 + OverReceiptBps) ÷ 10000`) → else `409 OVER_RECEIPT`.
- Net line cost = `Paid × UnitCostMinor − floor(Paid × UnitCostMinor × DiscountBps ÷ 10000)`; it is allocated to the batches received by quantity (floor per batch, remainder on the last) so the parts sum exactly to the net cost (`backend/data/money.md`), and each batch enters with `ReceiveAtCost(TotalCostMinor)`, never `UnitCost × Quantity` re-multiplied.
- Each batch is its own `GoodsReceiptLines` row with its `BatchId`, `Quantity`, `TotalCostMinor` (its allocated cost) and `UnitCostMinor = floor(TotalCostMinor ÷ Quantity)`, and its own `ReferenceId`, so two batches of one product never collide on the movement's unique key (`domains/inventory/stock-ledger.md`).
- Bonus units are normal stock: same FEFO, expiry and sale price as paid units; the shelf price never drops because the unit was free.
- Supplier, purchase line and branch are looked up with `TenantId` and the user's branches; another tenant's ids → `404`. Quantities are integers 0–1,000,000 with `Paid + Bonus > 0`, at most 20 batches per line, `DiscountBps` 0–10,000.

### Standard — adds

- Offers are dated rows `SupplierBonusOffers(TenantId, SupplierId, ProductId, BuyQty, BonusQty, ValidFrom, ValidTo)`; the PO line computes the expected bonus `floor(Paid ÷ BuyQty) × BonusQty` and stores it, but the received bonus is what the invoice and the receiver say; a difference is flagged for the buyer, not auto-corrected.
- A bonus delivered short stays open on the PO line (`OrderedBonus − ReceivedBonus`) and appears on the supplier follow-up report; a bonus delivered later is received against the same line with `Paid = 0` and zero cost, lowering the average then.
- The receipt line's `UnitCostMinor` is therefore the effective cost net of bonus, and supplier and expiry returns claim from it (`domains/pharmacy/expiry-returns-to-supplier.md`); a supplier who credits returns at the invoice price is a policy row confirmed from the signed terms, and the default cost spread is for the owner's accountant to confirm.
- Margin reports use the movement's issue cost, so bonus shows as margin only through the lower average, never as a separate "free" line.
- Returning paid units of a purchase whose bonus was already sold: the supplier may deduct the bonus share; the expected credit follows the supplier's return policy row, and the difference goes to accounts payable as the supplier's debit (`domains/accounting/accounts-payable.md`).

### Advanced — adds

- Bonus in another product: a zero-paid goods-receipt line linked to the paying line; the accountant's rule moves part of the paying line's cost to it (default: by public price value of each); one transaction for both.
- Target bonuses (free goods after a quarter's volume) are received against a bonus-only document with zero cost, referencing the supplier's statement.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10 + 1 at 30.00, `DiscountBps` 0, one batch | Net 30,000 piasters over 11 units in one `ReceiveAtCost(30000)`; the issue cost of each unit is derived later from `ValueMinor ÷ Quantity` |
| 20 + 2 at 12.50 with 5% discount, split 15 in batch A and 7 in batch B | Net `25000 − 1250 = 23750`; A gets `floor(23750 × 15 ÷ 22) = 16193`, B gets 7557; sum 23750 |
| Offer 10 + 1, buyer orders 25 | Expected bonus 2 stored on the line; supplier sends 3; received bonus 3, flagged as above the offer |
| Paid units delivered, bonus missing | `ReceivedBonus` 0, line shows 1 bonus open; average cost higher until it arrives |
| Bonus arrives a week later, different expiry | New goods-receipt line, `Paid = 0`, cost 0, its own batch |
| Paid 0 and bonus 0 on a line, or 21 batches | `400 VALIDATION_FAILED` at the edge |
| Batch quantities sum to 21 while paid + bonus is 22 | `400 VALIDATION_FAILED` with `Params: { Expected: 22 }` |
| Purchase line id of another tenant or branch | `404 NOT_FOUND`; the guarded update carries `TenantId` |
| Data at 100×: 4,000 goods-receipt lines a day per warehouse, 20 batches each at most | One guarded line update, one batched insert of receipt lines, one `ReceiveAtCost` per batch on the locked levels row; no per-unit work |
| Twice / parallel: the same receipt posted twice after a timeout | Client-generated receipt-line ids are primary keys; the retry hits them and the idempotency layer returns the first result; stock and value rise once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AllocateByQuantity(TotalMinor: bigint, Quantities: number[]): bigint[] {
  const Sum = BigInt(Quantities.reduce((A, Q) => A + Q, 0))
  if (Sum === 0n) return Quantities.map(() => 0n)
  const Parts = Quantities.map((Q) => (TotalMinor * BigInt(Q)) / Sum)
  Parts[Parts.length - 1] += TotalMinor - Parts.reduce((A, P) => A + P, 0n)
  return Parts
}

export async function ReceiveWithBonus(Tx: TTx, Ctx: TCtx, L: { PoLineId: string; BranchId: string; VariantId: string; Paid: number; Bonus: number; Batches: { GrnLineId: string; BatchId: string; Quantity: number }[] }) {
  const Bad = (Q: number) => !Number.isSafeInteger(Q) || Q < 0 || Q > 1_000_000
  if (Bad(L.Paid) || Bad(L.Bonus) || L.Paid + L.Bonus === 0 || L.Batches.length === 0 || L.Batches.length > 20 || L.Batches.some((B) => Bad(B.Quantity) || B.Quantity === 0)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantities", Code: "invalid" }])
  if (L.Batches.reduce((A, B) => A + B.Quantity, 0) !== L.Paid + L.Bonus) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Batches", Code: "sum_mismatch", Params: { Expected: L.Paid + L.Bonus } }])
  if (!Ctx.BranchIds.includes(L.BranchId)) throw new AppError("NOT_FOUND", 404)
  const [Line] = await Tx.update(PurchaseOrderLines)
    .set({ ReceivedQuantity: sql`${PurchaseOrderLines.ReceivedQuantity} + ${L.Paid}`, ReceivedBonus: sql`${PurchaseOrderLines.ReceivedBonus} + ${L.Bonus}` })
    .where(and(eq(PurchaseOrderLines.TenantId, Ctx.TenantId), eq(PurchaseOrderLines.Id, L.PoLineId), eq(PurchaseOrderLines.VariantId, L.VariantId),
      sql`${PurchaseOrderLines.ReceivedQuantity} + ${L.Paid} <= ${PurchaseOrderLines.OrderedQuantity} * (10000 + ${PurchaseOrderLines.OverReceiptBps}) / 10000`))
    .returning({ UnitCostMinor: PurchaseOrderLines.UnitCostMinor, DiscountBps: PurchaseOrderLines.DiscountBps })
  if (!Line) throw (await PoLineVisible(Tx, Ctx, L.PoLineId)) ? new AppError("OVER_RECEIPT", 409) : new AppError("NOT_FOUND", 404)
  const Gross = Line.UnitCostMinor * BigInt(L.Paid)
  const Net = Gross - (Gross * BigInt(Line.DiscountBps)) / 10_000n
  const Costs = AllocateByQuantity(Net, L.Batches.map((B) => B.Quantity))
  for (const [I, B] of L.Batches.entries()) {
    await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: L.BranchId, VariantId: L.VariantId, Quantity: B.Quantity, TotalCostMinor: Costs[I], Reason: "Receive", ReferenceType: "GoodsReceiptLine", ReferenceId: B.GrnLineId, UserId: Ctx.UserId })
  }
  return { NetCostMinor: Net, EffectiveUnitCostMinor: Net / BigInt(L.Paid + L.Bonus) }
}
```

The caller inserts, in the same transaction, the goods-receipt header and one line per batch (ids from the client) with `TotalCostMinor` from `Costs` and `UnitCostMinor = floor(TotalCostMinor ÷ Quantity)`, and adds each batch's quantity to `StockBatches`. Typechecked against drizzle-orm 0.44.7 (tables, `ReceiveAtCost` and `PoLineVisible` as stubs); `AllocateByQuantity(23750n, [15, 7])` returns `[16193n, 7557n]`.

Other stacks: ERPs model bonus as a zero-price line on the same receipt; keep the total cost unchanged so the average still falls by the bonus.

## Verify

- [ ] `[M]` Stock value after receiving 10 + 1 at 30.00 rises by exactly 30,000 piasters and quantity by 11.
- [ ] `[M]` Allocated batch costs always sum to the net line cost (property test over random splits).
- [ ] `[S]` A late bonus received with `Paid = 0` adds quantity and no value.
- [ ] `[S]` Retrying the same receipt changes stock and value once.
- [ ] `[A]` A bonus in another product moves the accountant's share of cost from the paying line.

## Pitfalls

- **Bonus received as a separate free product with no link** → margin reports show huge profit on "free" units and the supplier's bonus is never reconciled → bonus on the purchase line.
- **Unit cost stored as `30.00 ÷ 11` with decimals** → piasters drift on every issue → total cost into `ReceiveAtCost`, average derived.
- **Bonus quantity computed by the system and trusted** → mismatches with the invoice hide supplier shortfalls → record what arrived, flag the difference.
- **Shelf price lowered for bonus units** → selling below the printed price for no reason → bonus affects cost only.

## Related

`domains/inventory/purchase-orders-receiving.md` · `domains/inventory/inventory-valuation.md` · `domains/pharmacy/expiry-returns-to-supplier.md` · `domains/accounting/accounts-payable.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
