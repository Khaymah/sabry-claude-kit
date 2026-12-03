# Expiry returns to the supplier

- **Situation:** returning expired or near-expiry medicines to the distributor or the company (مرتجع الاكسباير / مرتجعات الصلاحية), pulling short-dated items off the shelf, each distributor's return conditions (how many months before expiry, a percentage of purchases, credit at a percentage of the invoice price), the distributor accepts part and rejects part, the credit note arrives weeks later, "we bought this batch from two distributors".
- **Skip when:** ordinary purchase returns of wrong or damaged goods at receipt (`domains/inventory/purchase-orders-receiving.md` covers them); the business destroys all expired stock and never claims credit (`domains/inventory/batches-expiry.md` write-off).
- **Decision:** an expiry return is a `SupplierReturns` document per supplier and branch, built only from batches already in `Quarantine`, each line capped by what that supplier delivered of that batch minus what was already returned to it (a guarded counter per supplier and batch), checked against the supplier's dated return policy on the dispatch date; stock and value leave on dispatch through the ledger, the expected credit becomes an open supplier receivable, and the supplier's credit note settles it line by line, with any shortfall posted as an expiry loss. Distributor terms (window, credit percentage, caps, cold-chain and controlled exclusions) are dated rows the client's purchasing pharmacist enters from the signed terms, never assumed; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One pharmacy, a few distributors, returns listed by hand from the near-expiry report |
| Standard | Several branches, policy per supplier, trace batch to supplier, credit notes matched per line |
| Advanced | Central returns warehouse consolidating branches, supplier caps on yearly returns, return campaigns, EDI credit notes |

## Rules

### Minimum — always, never cut

- Only `Quarantine` batches can be put on a return; the pull from the shelf is a status change done by a pharmacist or by the near-expiry job at the pharmacist's pull window, so pulled stock cannot be sold meanwhile (`domains/inventory/batches-expiry.md`).
- `SupplierBatchReceipts(TenantId, SupplierId, BranchId, BatchId, ReceivedBase, ReturnedBase, UnitNetCostMinor)` is raised by every batch-tracked goods receipt; `CHECK ("ReturnedBase" <= "ReceivedBase")`. A return line takes `UPDATE … SET "ReturnedBase" = "ReturnedBase" + $q WHERE "ReturnedBase" + $q <= "ReceivedBase" RETURNING` → else `409 RETURN_EXCEEDS_RECEIVED`.
- Stock leaves on dispatch with `Reason = 'SupplierReturn'`, `ReferenceType = 'SupplierReturnLine'`, by the guarded batch decrement and `IssueAtAverage` (`domains/inventory/stock-ledger.md`, `domains/inventory/inventory-valuation.md`), in the same transaction as the counters.
- Controlled drugs and cold-chain items never go through this flow unless the policy row says so; controlled stock leaves only through `domains/pharmacy/controlled-drugs-register.md`.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; a supplier, batch or return id outside them → `404`. Quantities are integers 1–1,000,000 base units; at most 500 lines per return; credit note number ≤ 40 chars.

### Standard — adds

- `SupplierReturnPolicies(TenantId, SupplierId, AcceptFromDaysBeforeExpiry, AcceptUntilDaysAfterExpiry, CreditBps, AllowsColdChain, ValidFrom date)`; the policy in force on the dispatch date (Cairo) is copied onto the return. A line whose batch is outside `[ExpiryDate − AcceptFrom, ExpiryDate + AcceptUntil]` → `409 RETURN_OUTSIDE_WINDOW`.
- Expected credit per line = `floor(UnitNetCostMinor × Quantity × CreditBps ÷ 10000)` in piasters; bonus units are credited per `domains/pharmacy/purchase-bonus-items.md`.
- Statuses: `Draft → Dispatched → (Credited | PartiallyCredited | Rejected) → Closed`; dispatch is a conditional update `WHERE "Status" = 'Draft'`. Lines are read-only after dispatch.
- The credit note is entered once: unique `(TenantId, SupplierId, CreditNoteNo)`; per line it records `AcceptedBase` and `CreditedMinor`; expected minus credited goes to an expiry-loss account through `domains/accounting/general-ledger.md`, and the supplier balance through `domains/accounting/accounts-payable.md`.
- Rejected goods either come back (received into a `Quarantine` batch, then written off or destroyed) or are destroyed by the supplier with their reference; never back to sellable.
- A report of open returns older than the owner's limit (default 60 days without a credit note) goes to purchasing weekly.

### Advanced — adds

- Branches send quarantined stock to a returns warehouse by transfer (`domains/inventory/transfers.md`); the warehouse returns to suppliers, with `SupplierBatchReceipts` kept per branch of receipt.
- Yearly cap (`CapBps` of purchases from that supplier) shown as a warning before dispatch; the supplier decides, so it does not block.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Batch L123 bought 40 from distributor A and 20 from B; 25 on hand, quarantined | A line to A for 25 is allowed (≤ 40); to B at most 20; total across both never above the 25 on hand (batch decrement guard → `409 OUT_OF_STOCK`) |
| Policy accepts from 90 days before expiry; batch expires in 120 days | `409 RETURN_OUTSIDE_WINDOW`; the batch stays in quarantine or goes back to sellable by a pharmacist |
| Batch expired 7 months ago, policy accepts up to 6 months after | `409 RETURN_OUTSIDE_WINDOW`; write-off through `domains/inventory/batches-expiry.md` |
| 30 units at net cost 12.50, `CreditBps` 8000 | Expected credit `floor(1250 × 30 × 8000 ÷ 10000) = 30000` piasters |
| Supplier credits 20 of 30 units | Line `PartiallyCredited`; the 10 units' expected credit posted as expiry loss; their outcome recorded (returned to us or destroyed by supplier) |
| Credit note `CN-889` entered twice | Unique key → `409 CREDIT_NOTE_DUPLICATE`; nothing posted twice |
| Return line for a batch the user's branch never received from that supplier | No `SupplierBatchReceipts` row → `409 RETURN_EXCEEDS_RECEIVED` |
| Supplier id or return id of another tenant | `404 NOT_FOUND`; the locked lookup carries `TenantId` |
| Data at 100×: 3M batch rows, near-expiry pull job over 2,000 branches | Partial index `Batches (TenantId, ExpiryDate) WHERE "Status" = 'Active'`; job pages by `(ExpiryDate, Id)` in chunks of 5,000, one short transaction per chunk |
| Twice / parallel: "dispatch" clicked twice, or two users dispatch two returns of the same batch to the same supplier | Conditional status update: the second click returns the dispatched return; the guarded counter lets the two returns together reach `ReceivedBase` at most, the late one gets `409 RETURN_EXCEEDS_RECEIVED` and rolls back |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DispatchExpiryReturn(Ctx: TCtx, ReturnId: string) {
  return db.transaction(async (Tx) => {
    const [Ret] = await Tx.update(SupplierReturns).set({ Status: "Dispatched", DispatchedAt: sql`now()`, DispatchedBy: Ctx.UserId })
      .where(and(eq(SupplierReturns.TenantId, Ctx.TenantId), inArray(SupplierReturns.BranchId, Ctx.BranchIds), eq(SupplierReturns.Id, ReturnId), eq(SupplierReturns.Status, "Draft")))
      .returning()
    if (!Ret) return GetDispatchedOrThrow(Tx, Ctx, ReturnId)
    const Today = CairoToday()
    const Policy = await PolicyOn(Tx, Ctx.TenantId, Ret.SupplierId, Today)
    const Lines = await Tx.select({ Id: SupplierReturnLines.Id, BatchId: SupplierReturnLines.BatchId, ProductId: SupplierReturnLines.ProductId, Quantity: SupplierReturnLines.QuantityBase, ExpiryDate: Batches.ExpiryDate, Status: Batches.Status })
      .from(SupplierReturnLines).innerJoin(Batches, and(eq(Batches.TenantId, Ctx.TenantId), eq(Batches.Id, SupplierReturnLines.BatchId)))
      .where(and(eq(SupplierReturnLines.TenantId, Ctx.TenantId), eq(SupplierReturnLines.ReturnId, Ret.Id))).orderBy(asc(SupplierReturnLines.BatchId))
    for (const L of Lines) {
      if (L.Status !== "Quarantine") throw new AppError("BATCH_NOT_QUARANTINED", 409, { BatchId: L.BatchId })
      if (!InWindow(L.ExpiryDate, Today, Policy.AcceptFromDaysBeforeExpiry, Policy.AcceptUntilDaysAfterExpiry)) throw new AppError("RETURN_OUTSIDE_WINDOW", 409, { BatchId: L.BatchId })
      const [Rec] = await Tx.update(SupplierBatchReceipts).set({ ReturnedBase: sql`${SupplierBatchReceipts.ReturnedBase} + ${L.Quantity}` })
        .where(and(eq(SupplierBatchReceipts.TenantId, Ctx.TenantId), eq(SupplierBatchReceipts.SupplierId, Ret.SupplierId), eq(SupplierBatchReceipts.BranchId, Ret.BranchId),
          eq(SupplierBatchReceipts.BatchId, L.BatchId), sql`${SupplierBatchReceipts.ReturnedBase} + ${L.Quantity} <= ${SupplierBatchReceipts.ReceivedBase}`))
        .returning({ UnitNetCostMinor: SupplierBatchReceipts.UnitNetCostMinor })
      if (!Rec) throw new AppError("RETURN_EXCEEDS_RECEIVED", 409, { BatchId: L.BatchId })
      await IssueFromBatch(Tx, { TenantId: Ctx.TenantId, BranchId: Ret.BranchId, ProductId: L.ProductId, BatchId: L.BatchId, Quantity: L.Quantity, Reason: "SupplierReturn", ReferenceType: "SupplierReturnLine", ReferenceId: L.Id, UserId: Ctx.UserId })
      const Expected = (Rec.UnitNetCostMinor * BigInt(L.Quantity) * BigInt(Policy.CreditBps)) / 10_000n
      await Tx.update(SupplierReturnLines).set({ ExpectedCreditMinor: Expected })
        .where(and(eq(SupplierReturnLines.TenantId, Ctx.TenantId), eq(SupplierReturnLines.Id, L.Id)))
    }
    return Ret
  })
}
```

`IssueFromBatch` is the guarded `StockBatches` decrement plus `IssueAtAverage` with the same reference; it throws `409 OUT_OF_STOCK`, which rolls back the whole dispatch. Lines are processed in `BatchId` order so two dispatches never deadlock. `InWindow` compares `date` strings in the Cairo calendar. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same guarded per-supplier counter; never derive "returnable" from a `SUM` read before the write.

## Verify

- [ ] `[M]` A batch not in `Quarantine` cannot be dispatched; a sellable batch never leaves on a return.
- [ ] `[S]` Two parallel returns of 30 against `ReceivedBase` 40 → one dispatches, one gets 409.
- [ ] `[S]` A batch outside the policy window on the dispatch date returns `RETURN_OUTSIDE_WINDOW`.
- [ ] `[S]` Entering the same credit note twice returns 409 and posts once.
- [ ] `[A]` A branch-to-warehouse transfer keeps the per-branch supplier counters correct.

## Pitfalls

- **Returning to "the supplier of the product"** → credit claimed from a distributor who never sold that batch → trace by batch and receipt.
- **Stock left on hand until the credit arrives** → returned boxes still counted and even sold → issue on dispatch.
- **Expected credit treated as received** → supplier balance wrong for months → open receivable until the credit note.
- **Hard-coded "accept 3 months before expiry"** → each distributor differs and terms change → dated policy rows.

## Related

`domains/inventory/purchase-orders-receiving.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/inventory-valuation.md` · `domains/accounting/accounts-payable.md` · `domains/pharmacy/purchase-bonus-items.md` · `backend/data/effective-dating.md`
