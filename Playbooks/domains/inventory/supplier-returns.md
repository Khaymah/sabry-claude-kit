# Supplier returns (return to vendor)

- **Situation:** "مرتجع مشتريات" after the goods were stocked, a supplier's return authorisation number (RMA), goods waiting for the supplier's driver, the supplier sends a replacement instead of a credit, the supplier refuses the return, returning items bought months ago without a purchase order, "we returned it but the supplier balance didn't change", the value of returned goods vs what the supplier credits.
- **Skip when:** goods rejected at the door or at inspection before they entered stock (`domains/inventory/receiving-quality-inspection.md`); the basic per-PO-line cap and guarded decrement, already in `domains/inventory/purchase-orders-receiving.md`; customer returns (`domains/commerce/returns.md`).
- **Decision:** a supplier return is a document `Draft → Approved → Dispatched → Credited | Replaced`, plus `Refused` and `Cancelled`, whose lines each point at the goods receipt line they return (capped by that line's received minus already returned); approval reserves the goods, dispatch issues them at average cost and posts one entry debiting "goods returned, not yet credited" at the claimed amount (the receipt's unit cost), crediting inventory at the issue cost and booking the difference as a purchase price variance; the supplier's credit note or replacement clears that account. Statuses, account roles and codes are defaults when the project has none; the per-receipt-line cap, movements for every quantity change and one entry per dispatch are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Return against a receipt, stock out, supplier credit entered in payables |
| Standard | Approval and hold, RMA number, dispatch entry with price variance, credit or replacement matching, refusal |
| Advanced | Returns without a receipt link by supplier history, return charges and restocking fees, e-invoice credit notes received from the authority |

## Rules

### Minimum — always, never cut

- Each return line references a `GoodsReceiptLines` row of the same tenant and supplier; the cap is taken at approval by a guarded update: `UPDATE "GoodsReceiptLines" SET "ReturnedQuantity" = "ReturnedQuantity" + $q WHERE "TenantId" = $t AND "Id" = $l AND "ReturnedQuantity" + $q <= "Quantity" RETURNING "UnitCostMinor"` → no row → `409 RETURN_EXCEEDS_RECEIVED`. When the receipt has a PO, the PO line's `ReturnedQuantity` is raised in the same transaction (`purchase-orders-receiving.md`).
- Stock leaves only at dispatch, through `IssueAtAverage` with `Reason = 'SupplierReturn'`, `ReferenceType = 'SupplierReturnLine'` (`domains/inventory/inventory-valuation.md`); never by editing stock.
- Quantities are integers 1–1,000,000, at most 500 lines, a receipt line once per return → else `400 VALIDATION_FAILED` with `Details`. Supplier, receipt line and branch of another tenant or outside the user's branches → `404`.
- Status moves are guarded updates (`backend/workflows/state-machines.md`); dispatching twice → `409 INVALID_STATE`.

### Standard — adds

- Approval reserves every line (`domains/inventory/reservations.md`, `OwnerType = 'SupplierReturn'`, `ExpiresAt` = the supplier's pickup deadline, extendable); the reserved goods cannot be sold or transferred while waiting for the driver. The supplier's RMA number (1–50 characters) is stored when the supplier requires one.
- Dispatch, one transaction: issue each line `FromReserved`; claimed amount = `UnitCostMinor × q` from the receipt line; post through `PostDocument` (`SourceType = 'SupplierReturn'`, `Purpose = 'Dispatch'`): debit `GoodsReturnedNotCredited` (party = supplier) with the claim, credit `Inventory` with the issue cost, and the difference to `PurchasePriceVariance` (`domains/accounting/general-ledger.md`, `domains/accounting/journal-entries.md`); a return with `Kind = 'Expiry'` (`SupplierReturns.Kind` is `Standard` by default, `domains/pharmacy/expiry-returns-to-supplier.md`) posts that difference to `ExpiryLoss` instead. Under FIFO the issue cost is the receipt layer's cost and there is no variance.
- Credit: the supplier's credit note is entered in payables and matched to the return; it debits `Payables` and credits `GoodsReturnedNotCredited` (`domains/accounting/accounts-payable.md`). A credit below the claim leaves the difference open for follow-up; writing it off is a separate approved entry. Its VAT effect follows the supplier's tax document; confirm the treatment with the owner's accountant (`domains/accounting/e-invoice-egypt.md`).
- Replacement: the replacement is received against the return (not a new PO) with `ReceiveAtCost` at the claimed amount, which clears `GoodsReturnedNotCredited`; a partial replacement leaves the rest to be credited.
- Refused after dispatch: the goods come back with `ReceiveAtCost` at the dispatch's issue cost and the dispatch entry is reversed (`Purpose = 'Reverse'`); the receipt line's `ReturnedQuantity` goes back down by a guarded decrement.
- A report of open returns (dispatched, not credited) by supplier and age; it must equal the `GoodsReturnedNotCredited` balance.

### Advanced — adds

- Return without a known receipt: the server picks the supplier's latest receipt lines of that variant with room left, newest first, and splits the return across them; the user never types a cost.
- Restocking fees or return freight charged by the supplier are lines on its credit note, posted to expense.
- Batch and serial returns name the batch or serials (`domains/inventory/batches-expiry.md`, `domains/inventory/serial-numbers-warranty.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Received 20 at 50.00, already returned 15, return 8 | `409 RETURN_EXCEEDS_RECEIVED`; nothing reserved |
| Return 5 bought at 50.00 when today's average is 46.00 | Claim 25,000; inventory credited 23,000; price variance credit 2,000 |
| Approved return, but the till sells the last units before pickup | Impossible: approval reserved them; the till sees `Quantity − Reserved` |
| Pickup deadline passes and the hold expires before dispatch | Goods are sellable again; dispatch fails with `409 OUT_OF_STOCK`, nothing issued, until the hold is extended or the return re-approved |
| Supplier credits 20,000 of a 25,000 claim | 5,000 stays open on the return; closing it needs an approved write-off entry |
| Supplier sends 5 replacement units | Received against the return at 25,000; `GoodsReturnedNotCredited` cleared; status `Replaced` |
| Supplier refuses after dispatch | Goods received back at the dispatch cost; dispatch entry reversed; `ReturnedQuantity` restored |
| Receipt line id of another tenant or another supplier | `404`; looked up with `TenantId` and `SupplierId` |
| Dispatch posted on 1 March 00:30 Cairo, the period of February closed | Entry dated 1 March (Cairo date); February untouched |
| Data at 100× (8,000 open returns, 300 suppliers) | Open-returns report on partial index `(TenantId, SupplierId, DispatchedAt) WHERE "Status" = 'Dispatched'`; matching a credit note loads its return by id |
| Twice / parallel: two returns against the same receipt line, 10 left, each for 8 | Guarded `ReturnedQuantity` update: one succeeds, the other gets `409 RETURN_EXCEEDS_RECEIVED` |
| Twice / parallel: dispatch pressed twice | Guarded `Approved → Dispatched`: one set of movements, one entry; the other gets `409 INVALID_STATE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DispatchSupplierReturn(Db: Db, Ctx: Ctx, ReturnId: string, Today: string) {
  return Db.transaction(async (Tx) => {
    const [Doc] = await Tx.update(SupplierReturns).set({ Status: "Dispatched", DispatchedAt: new Date(), DispatchedBy: Ctx.UserId })
      .where(and(eq(SupplierReturns.TenantId, Ctx.TenantId), eq(SupplierReturns.Id, ReturnId), eq(SupplierReturns.Status, "Approved"), inArray(SupplierReturns.BranchId, Ctx.BranchIds)))
      .returning({ BranchId: SupplierReturns.BranchId, SupplierId: SupplierReturns.SupplierId, Kind: SupplierReturns.Kind })
    if (!Doc) throw new AppError("INVALID_STATE", 409)
    const Lines = await Tx.select({ Id: SupplierReturnLines.Id, VariantId: SupplierReturnLines.VariantId, Quantity: SupplierReturnLines.Quantity, ClaimMinor: SupplierReturnLines.ClaimMinor })
      .from(SupplierReturnLines).where(and(eq(SupplierReturnLines.TenantId, Ctx.TenantId), eq(SupplierReturnLines.ReturnId, ReturnId))).orderBy(asc(SupplierReturnLines.VariantId))
    const Held = await Tx.update(Reservations).set({ Status: "Converted" }).where(and(eq(Reservations.TenantId, Ctx.TenantId),
      eq(Reservations.OwnerType, "SupplierReturn"), eq(Reservations.OwnerId, ReturnId), eq(Reservations.Status, "Active"))).returning({ Id: Reservations.Id })
    if (Held.length !== Lines.length) throw new AppError("OUT_OF_STOCK", 409, { Reason: "HoldExpired" })
    let Claim = 0n
    let Cost = 0n
    for (const L of Lines) {
      const Issued = await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Doc.BranchId, VariantId: L.VariantId, Quantity: L.Quantity, FromReserved: L.Quantity,
        Reason: "SupplierReturn", ReferenceType: "SupplierReturnLine", ReferenceId: L.Id, UserId: Ctx.UserId })
      Claim += L.ClaimMinor
      Cost += Issued.TotalCostMinor
    }
    const VarianceRole = Doc.Kind === "Expiry" ? "ExpiryLoss" : "PurchasePriceVariance"
    const M = await MappedAccounts(Tx, Ctx.TenantId, ["GoodsReturnedNotCredited", "Inventory", VarianceRole])
    const Diff = Claim - Cost
    const Entry: TLine[] = [
      { AccountId: M.GoodsReturnedNotCredited, DebitMinor: Claim, CreditMinor: 0n, PartyType: "Supplier", PartyId: Doc.SupplierId },
      { AccountId: M.Inventory, DebitMinor: 0n, CreditMinor: Cost },
    ]
    if (Diff !== 0n) Entry.push(Diff > 0n ? { AccountId: M[VarianceRole], DebitMinor: 0n, CreditMinor: Diff } : { AccountId: M[VarianceRole], DebitMinor: -Diff, CreditMinor: 0n })
    await PostDocument(Tx, Ctx.TenantId, { Type: "SupplierReturn", Id: ReturnId, Purpose: "Dispatch", Date: Today }, Entry.filter((L) => L.DebitMinor > 0n || L.CreditMinor > 0n))
    return { ClaimMinor: String(Claim), CostMinor: String(Cost) }
  })
}
```

`ClaimMinor` was fixed at approval from the receipt line's `UnitCostMinor × Quantity` inside the guarded `ReturnedQuantity` update, so the claim never uses today's cost. The receipt-line cap was taken at approval, so dispatch only converts the hold. Holds are converted first under the `Status = 'Active'` guard, so a hold the expiry job already released fails the dispatch with `409 OUT_OF_STOCK` instead of subtracting `Reserved` twice. Lines are issued in variant order to avoid deadlocks with sales on the same items. `MappedAccounts` reads `AccountMappings` by role with the tenant filter (`domains/accounting/chart-of-accounts.md`).

Other stacks: ERPNext "Purchase Return" and Odoo "return picking" + vendor credit note map to the same states; add the not-yet-credited account if the setup posts straight to payables.

## Verify

- [ ] `[M]` Returning more than a receipt line's remaining quantity is 409, also under two parallel requests.
- [ ] `[M]` Dispatch writes one `SupplierReturn` movement per line and one balanced entry; a second dispatch is 409.
- [ ] `[S]` Approved return quantities cannot be sold before pickup.
- [ ] `[S]` Open dispatched returns equal the `GoodsReturnedNotCredited` balance per supplier.
- [ ] `[S]` A refusal restores stock, `ReturnedQuantity` and the ledger exactly.
- [ ] `[A]` A return without a receipt link splits across the newest receipts and never exceeds any of them.

## Pitfalls

- **Supplier return credited straight to payables at dispatch** → payables show a credit the supplier never issued → interim account cleared by the real credit note.
- **Claim at today's average** → the supplier is asked for a price they never charged → receipt line cost.
- **Stock removed at approval** → reports show goods gone while they sit in the warehouse for weeks → reserve at approval, issue at dispatch.
- **No cap per receipt line** → more returned than ever bought → guarded `ReturnedQuantity`.

## Related

`domains/inventory/purchase-orders-receiving.md` · `domains/inventory/inventory-valuation.md` · `domains/inventory/reservations.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/general-ledger.md` · `domains/accounting/journal-entries.md` · `domains/inventory/receiving-quality-inspection.md` · `backend/workflows/state-machines.md`
