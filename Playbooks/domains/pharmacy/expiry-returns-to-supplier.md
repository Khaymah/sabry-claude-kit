# Expiry returns to the supplier

- **Situation:** returning expired or near-expiry medicines to the distributor or the company (مرتجع الاكسباير / مرتجعات الصلاحية), pulling short-dated items off the shelf, each distributor's return conditions (how many months before expiry, a percentage of purchases, credit at a percentage of the invoice price), the distributor accepts part and rejects part, the credit note arrives weeks later, "we bought this batch from two distributors".
- **Skip when:** ordinary purchase returns of wrong or damaged goods at receipt (`domains/inventory/purchase-orders-receiving.md` covers them); the business destroys all expired stock and never claims credit (`domains/inventory/batches-expiry.md` write-off).
- **Decision:** an expiry return is a supplier return of `domains/inventory/supplier-returns.md` with `Kind = 'Expiry'`: the same `SupplierReturns` document and states, the cap per goods-receipt line on `GoodsReceiptLines.ReturnedQuantity` taken at approval, reserve at approval, issue at dispatch, the credit note clearing `GoodsReturnedNotCredited`. It adds four rules: lines take only `Quarantine` batches; each line points at the receipt line through which that supplier delivered that batch to that branch; the batch's expiry is inside the supplier's dated return window on the approval date; and the claim is `floor(UnitCostMinor × Quantity × CreditBps ÷ 10000)` from the receipt line, with the gap between the issue cost and the claim posted to `ExpiryLoss` instead of purchase price variance. Distributor terms (window, credit percentage, caps, cold-chain and controlled exclusions) are dated policy rows entered from the signed terms and confirmed with the owner's accountant; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One pharmacy, a few distributors, returns listed by hand from the near-expiry report |
| Standard | Several branches, policy per supplier, trace batch to supplier, credit notes matched per line |
| Advanced | Central returns warehouse consolidating branches, supplier caps on yearly returns, return campaigns, EDI credit notes |

## Rules

### Minimum — always, never cut

- Only `Quarantine` batches can be put on a return; the pull from the shelf is a status change done by a pharmacist or by the near-expiry job at the pharmacist's pull window, so pulled stock cannot be sold meanwhile (`domains/inventory/batches-expiry.md`).
- `SupplierReturnLines(… GoodsReceiptLineId, BatchId, Quantity, ClaimMinor)`. Every batch received is its own receipt line with its `BatchId` (`domains/pharmacy/purchase-bonus-items.md`), so a batch bought from two distributors has two separately capped lines. Approval raises `ReturnedQuantity` by the guarded update of `supplier-returns.md`, also filtered by the return's supplier and branch and the line's `BatchId` → over the cap `409 RETURN_EXCEEDS_RECEIVED`; no such receipt line → `404`.
- Stock leaves only at dispatch through `DispatchSupplierReturn` (`IssueAtAverage`, `Reason = 'SupplierReturn'`) plus the guarded `StockBatches` decrement (`409 OUT_OF_STOCK`), in one transaction.
- Controlled drugs and cold-chain items never go through this flow unless the policy row says so; controlled stock leaves only through `domains/pharmacy/controlled-drugs-register.md`.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; a supplier, batch, receipt line or return id outside them → `404`. Quantities are integers 1–1,000,000 base units; at most 500 lines per return; credit note number ≤ 40 chars.

### Standard — adds

- `SupplierReturnPolicies(Id, TenantId, SupplierId, AcceptFromDaysBeforeExpiry, AcceptUntilDaysAfterExpiry, CreditBps, AllowsColdChain, ValidFrom date)`; the row in force on the approval date (Cairo) is stored on the return. A batch outside `[ExpiryDate − AcceptFrom, ExpiryDate + AcceptUntil]` → `409 RETURN_OUTSIDE_WINDOW`; no policy row → `409 RETURN_POLICY_MISSING`, never an assumed window.
- `ClaimMinor` is fixed at approval in piasters from the receipt line's `UnitCostMinor`, which is the cost net of bonus by default (`domains/pharmacy/purchase-bonus-items.md`); a supplier who credits at the invoice price is a policy row confirmed from the signed terms.
- Dispatch posts as `supplier-returns.md` does, except that the difference between the issue cost and the claim goes to `ExpiryLoss` (`domains/accounting/general-ledger.md`); the account choice is the owner's accountant's.
- The credit note is entered once: unique `(TenantId, SupplierId, CreditNoteNo)` → `409 CREDIT_NOTE_DUPLICATE`; per line it records `AcceptedQuantity` and `CreditedMinor`. A credit below the claim stays open on `GoodsReturnedNotCredited` until an approved write-off entry moves it to `ExpiryLoss`.
- Rejected units the supplier sends back are received with `ReceiveAtCost` at their share of the dispatch issue cost into the `Quarantine` batch, and the receipt line's `ReturnedQuantity` goes down by a guarded decrement (the refusal path of `supplier-returns.md`); they never return to sellable. Units the supplier destroys keep their reference.
- A report of open expiry returns older than the owner's limit (default 60 days without a credit note) goes to purchasing weekly.

### Advanced — adds

- Branches send quarantined stock to a returns warehouse by transfer (`domains/inventory/transfers.md`); the claim still points at the branch's receipt lines.
- Yearly cap (`CapBps` of purchases from that supplier) shown as a warning before approval; the supplier decides, so it does not block.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Batch L123 bought 40 from distributor A and 20 from B; 25 on hand, quarantined | A line to A is capped by A's receipt line (≤ 40), to B by B's (≤ 20); together never above the 25 on hand: the dispatch's batch decrement → `409 OUT_OF_STOCK` |
| Policy accepts from 90 days before expiry; batch expires in 120 days | `409 RETURN_OUTSIDE_WINDOW` at approval; the batch stays in quarantine or a pharmacist releases it |
| Batch expired 7 months ago, policy accepts up to 6 months after | `409 RETURN_OUTSIDE_WINDOW`; write-off through `domains/inventory/batches-expiry.md` |
| 30 units, receipt cost 12.50, `CreditBps` 8000, average cost at dispatch 12.80 | Claim `floor(1250 × 30 × 8000 ÷ 10000) = 30000`; inventory credited 38,400; `ExpiryLoss` debited 8,400 |
| Supplier credits 20 of the 30 units (20,000) | 10,000 stays open on `GoodsReturnedNotCredited` until an approved write-off to `ExpiryLoss`; the 10 units' outcome recorded (sent back to us or destroyed) |
| Credit note `CN-889` entered twice | `409 CREDIT_NOTE_DUPLICATE`; nothing posted twice |
| Line names a receipt line of another supplier, branch or batch | `404 NOT_FOUND`; nothing reserved |
| Supplier id or return id of another tenant | `404 NOT_FOUND`; the guarded update carries `TenantId` |
| Data at 100×: 3M batch rows, near-expiry pull job over 2,000 branches | Partial index `Batches (TenantId, ExpiryDate, Id) WHERE "Status" = 'Active'`; the job runs per tenant, keyset pages by `(ExpiryDate, Id)` of 5,000, one short transaction per page |
| Twice / parallel: "approve" clicked twice, or two returns of the same batch to the same supplier | Guarded `Draft → Approved`: the second click gets `409 INVALID_STATE`; the guarded `ReturnedQuantity` lets the two returns together reach the receipt line's quantity at most, the late one gets `409 RETURN_EXCEEDS_RECEIVED` and rolls back |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveExpiryReturn(Ctx: TCtx, ReturnId: string) {
  return db.transaction(async (Tx) => {
    const [Ret] = await Tx.update(SupplierReturns).set({ Status: "Approved", ApprovedAt: sql`now()`, ApprovedBy: Ctx.UserId })
      .where(and(eq(SupplierReturns.TenantId, Ctx.TenantId), inArray(SupplierReturns.BranchId, Ctx.BranchIds), eq(SupplierReturns.Id, ReturnId), eq(SupplierReturns.Kind, "Expiry"), eq(SupplierReturns.Status, "Draft")))
      .returning({ Id: SupplierReturns.Id, SupplierId: SupplierReturns.SupplierId, BranchId: SupplierReturns.BranchId })
    if (!Ret) throw (await ReturnVisible(Tx, Ctx, ReturnId)) ? new AppError("INVALID_STATE", 409) : new AppError("NOT_FOUND", 404)
    const Today = CairoToday()
    const Policy = await PolicyOn(Tx, Ctx.TenantId, Ret.SupplierId, Today)
    if (!Policy) throw new AppError("RETURN_POLICY_MISSING", 409)
    const Lines = await Tx.select({ Id: SupplierReturnLines.Id, ReceiptLineId: SupplierReturnLines.GoodsReceiptLineId, BatchId: SupplierReturnLines.BatchId, Quantity: SupplierReturnLines.Quantity, ExpiryDate: Batches.ExpiryDate, BatchStatus: Batches.Status })
      .from(SupplierReturnLines).innerJoin(Batches, and(eq(Batches.TenantId, Ctx.TenantId), eq(Batches.Id, SupplierReturnLines.BatchId)))
      .where(and(eq(SupplierReturnLines.TenantId, Ctx.TenantId), eq(SupplierReturnLines.ReturnId, Ret.Id))).orderBy(asc(SupplierReturnLines.GoodsReceiptLineId))
    for (const L of Lines) {
      if (L.BatchStatus !== "Quarantine") throw new AppError("BATCH_NOT_QUARANTINED", 409, { BatchId: L.BatchId })
      if (!InWindow(L.ExpiryDate, Today, Policy)) throw new AppError("RETURN_OUTSIDE_WINDOW", 409, { BatchId: L.BatchId })
      const [Rec] = await Tx.update(GoodsReceiptLines).set({ ReturnedQuantity: sql`${GoodsReceiptLines.ReturnedQuantity} + ${L.Quantity}` })
        .where(and(eq(GoodsReceiptLines.TenantId, Ctx.TenantId), eq(GoodsReceiptLines.Id, L.ReceiptLineId), eq(GoodsReceiptLines.SupplierId, Ret.SupplierId),
          eq(GoodsReceiptLines.BranchId, Ret.BranchId), eq(GoodsReceiptLines.BatchId, L.BatchId), sql`${GoodsReceiptLines.ReturnedQuantity} + ${L.Quantity} <= ${GoodsReceiptLines.Quantity}`))
        .returning({ UnitCostMinor: GoodsReceiptLines.UnitCostMinor })
      if (!Rec) throw (await ReceiptLineVisible(Tx, Ctx.TenantId, Ret, L)) ? new AppError("RETURN_EXCEEDS_RECEIVED", 409, { LineId: L.Id }) : new AppError("NOT_FOUND", 404)
      await Tx.update(SupplierReturnLines).set({ ClaimMinor: (Rec.UnitCostMinor * BigInt(L.Quantity) * Policy.CreditBps) / 10_000n })
        .where(and(eq(SupplierReturnLines.TenantId, Ctx.TenantId), eq(SupplierReturnLines.Id, L.Id)))
    }
    await ReserveReturnLines(Tx, Ctx, Ret.Id, Policy.Id)
    return Ret
  })
}
```

`SupplierId` and `BranchId` on `GoodsReceiptLines` are the receipt header's (denormalised, or an `EXISTS` on `GoodsReceipts`). `ReserveReturnLines` stores the policy id on the return and reserves each line as `supplier-returns.md` does. Lines are processed in receipt-line order so two approvals never deadlock. `InWindow` compares `date` strings in the Cairo calendar; `Policy.CreditBps` is a `bigint`. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same guarded counter per receipt line; never derive "returnable" from a `SUM` read before the write.

## Verify

- [ ] `[M]` A batch not in `Quarantine` cannot be approved on a return; a sellable batch never leaves on one.
- [ ] `[S]` Two parallel returns of 30 against one receipt line of 40 → one approves, one gets 409.
- [ ] `[S]` A batch outside the policy window on the approval date returns `RETURN_OUTSIDE_WINDOW`; no policy row returns `RETURN_POLICY_MISSING`.
- [ ] `[S]` Entering the same credit note twice returns 409 and posts once; open expiry returns equal the `GoodsReturnedNotCredited` balance per supplier.
- [ ] `[A]` A branch-to-warehouse transfer keeps claims pointing at the branch's receipt lines.

## Pitfalls

- **Returning to "the supplier of the product"** → credit claimed from a distributor who never sold that batch → trace by batch and receipt line.
- **Stock left on hand until the credit arrives** → returned boxes still counted and even sold → reserve at approval, issue at dispatch.
- **Expected credit treated as received** → supplier balance wrong for months → open `GoodsReturnedNotCredited` until the credit note.
- **Hard-coded "accept 3 months before expiry"** → each distributor differs and terms change → dated policy rows.

## Related

`domains/inventory/supplier-returns.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/inventory-valuation.md` · `domains/accounting/accounts-payable.md` · `domains/pharmacy/purchase-bonus-items.md` · `backend/data/effective-dating.md`
